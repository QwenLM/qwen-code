/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-browser parity regression between the two sidebar consumers:
 *
 * - Daemon: the real app entry driven by the shared mockDaemon scenario.
 * - Managed: the real ManagedAgentWebShell in host-slot mode
 *   (e2e/fixtures/sidebar-parity-managed.html) over a mocked Java backend.
 *
 * Pins the geometry the shared WebShellSidebar.module.css row vocabulary
 * owns (row padding/radius/gap, title font axis, status slot box, running dot
 * box/color, active-row background) at desktop and phone viewports in both
 * themes, plus shared interaction (hover tooltip, overflow measurement,
 * click/tap selection). Container chrome (sidebar vs host slot, drawer vs
 * inline nav) is a documented legitimate difference and is NOT compared.
 *
 * Pre-integration divergences exercised here (see
 * docs/design/sidebar-core-parity-gates.md):
 * - D3: the Daemon mobile action-sheet form skips title measurement; the
 *   inline Managed mobile row still measures on focus.
 * - D4: the Daemon mobile row lives in a drawer opened via Toggle menu; the
 *   Managed host-slot nav is inline. Selection on Daemon mobile navigates,
 *   on Managed it flips aria-current in place.
 * - D5: mobile row height is content-dependent: both rows carry a trailing
 *   actions trigger, but the Daemon touch form sizes it at 36px (row 40px)
 *   while the Managed shared sessionActionButton measures 26px (row 34px);
 *   pinned by a structural floor with both measurements attached.
 */

import { devices, expect, test, type Locator } from '@playwright/test';
import {
  captureScreenshot,
  completeReplay,
  freezeWallClock,
  gotoSession,
  installScenario,
  resolveBaseURL,
  type VisualTheme,
} from './harness';
import { createWebShellDaemonScenario } from '../utils/mockDaemon';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { JavaAgentSession } from '../../components/managed/java-managed-agent-client';

const PARITY_TITLE = 'Parity running session with a deliberately long title';
const IDLE_TITLE = 'Parity idle session';
const SESSION_DATE = '2026-10-16T08:00:00.000Z';
const EPOCH = Date.parse(SESSION_DATE);
const THEMES: readonly VisualTheme[] = ['dark', 'light'];
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 },
] as const;

function parityDaemonScenario() {
  const workspaceCwd = '/tmp/qwen-sidebar-parity';
  const sessions: DaemonSessionSummary[] = [
    {
      sessionId: 'parity-running',
      workspaceCwd,
      createdAt: SESSION_DATE,
      updatedAt: SESSION_DATE,
      displayName: PARITY_TITLE,
      clientCount: 1,
      hasActivePrompt: true,
    },
    {
      sessionId: 'parity-idle',
      workspaceCwd,
      createdAt: SESSION_DATE,
      updatedAt: SESSION_DATE,
      displayName: IDLE_TITLE,
      clientCount: 0,
      hasActivePrompt: false,
    },
  ];
  return createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'parity-running',
    displayName: PARITY_TITLE,
    sessions,
  });
}

function managedSession(
  sessionId: string,
  title: string,
  turnStatus: 'running' | 'completed',
): JavaAgentSession {
  return {
    sessionId,
    title,
    agentId: 'agent-a',
    status: 'active',
    createdAt: EPOCH,
    updatedAt: EPOCH,
    lastSequence: 0,
    activeTurn: {
      sessionId,
      turnId: `turn-${sessionId}`,
      status: turnStatus,
      submittedAt: EPOCH,
    },
    environment: { state: 'ready' },
    capabilities: {
      actions: false,
      artifacts: false,
      tasks: false,
      workspaceTurns: false,
    },
  } as JavaAgentSession;
}

async function installManagedParityBackend(
  page: import('@playwright/test').Page,
) {
  const running = managedSession('parity-running', PARITY_TITLE, 'running');
  const idle = {
    ...managedSession('parity-idle', IDLE_TITLE, 'completed'),
    prs: [
      {
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        createdAt: SESSION_DATE,
        state: 'open',
      },
    ],
  };
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    if (path.endsWith('/sessions/query'))
      return route.fulfill({ json: { data: [running, idle], hasMore: false } });
    if (path.endsWith('/sessions/get'))
      return route.fulfill({
        json: body?.sessionId === idle.sessionId ? idle : running,
      });
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [],
          hasMore: false,
          capabilities: { workspaceBinding: false },
        },
      });
    if (path.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (path.endsWith('/workspace-extensions/query'))
      return route.fulfill({ json: { supported: false, extensions: [] } });
    if (path.endsWith('/transcript/query'))
      return route.fulfill({
        json: {
          items: [],
          events: [],
          lastSequence: 0,
          coveredSequence: 0,
          hasMore: false,
        },
      });
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    return route.fulfill({ json: body ?? {} });
  });
}

/**
 * Class-owned row geometry only. Container-dependent values (row/title
 * width) are deliberately excluded: the Daemon sidebar and the Managed host
 * slot are different chrome, and that difference is legitimate.
 */
async function rowMetrics(row: Locator) {
  return row.evaluate((el) => {
    const cs = getComputedStyle(el);
    const title = el.querySelector<HTMLElement>(
      '[data-web-shell-session-title]',
    );
    const tcs = title ? getComputedStyle(title) : null;
    const slot = el.querySelector<HTMLElement>('[class*="sessionStatusSlot"]');
    const scs = slot ? getComputedStyle(slot) : null;
    const dot = el.querySelector<HTMLElement>(
      '[data-web-shell-session-running]',
    );
    const dcs = dot ? getComputedStyle(dot) : null;
    return {
      rowHeight: el.getBoundingClientRect().height,
      titleBoxHeight: title?.getBoundingClientRect().height ?? null,
      paddingTop: cs.paddingTop,
      paddingBottom: cs.paddingBottom,
      paddingLeft: cs.paddingLeft,
      borderRadius: cs.borderRadius,
      gap: cs.gap,
      activeBackground: cs.backgroundColor,
      titleFontSize: tcs?.fontSize ?? null,
      titleLineHeight: tcs?.lineHeight ?? null,
      titleOverflow: tcs?.overflow ?? null,
      titleOverflowMarked:
        title?.hasAttribute('data-web-shell-title-overflow') ?? false,
      slotWidth: scs?.width ?? null,
      slotHeight: scs?.height ?? null,
      slotPosition: scs?.position ?? null,
      dotWidth: dcs?.width ?? null,
      dotHeight: dcs?.height ?? null,
      dotColor: dcs?.color ?? null,
    };
  });
}

async function expectStaticDesktopTitle(title: Locator) {
  const label = title.locator('[data-desktop-title]');
  await expect(label).toHaveCSS('text-overflow', 'ellipsis');
  await expect(label).toHaveCSS('animation-name', 'none');
  expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
    true,
  );
  await expect(title).not.toHaveAttribute('data-web-shell-title-overflow');
}

function expectGeometryParity(
  daemon: Awaited<ReturnType<typeof rowMetrics>>,
  managed: Awaited<ReturnType<typeof rowMetrics>>,
  options: { strictRowHeight: boolean },
) {
  if (options.strictRowHeight) {
    expect(managed.rowHeight).toBeCloseTo(daemon.rowHeight, 1);
  } else {
    // D5: mobile row height is content-dependent, not class-owned. The
    // Daemon action-sheet row always carries a 36px touch "More actions"
    // button (measured row 40px); the Managed row's shared
    // sessionActionButton trigger measures 26px (row 34px). Pin the
    // structural floor instead, and record both measurements.
    for (const [name, metrics] of [
      ['daemon', daemon],
      ['managed', managed],
    ] as const) {
      const lineBox = parseFloat(metrics.titleLineHeight ?? '0');
      const padBlock =
        parseFloat(metrics.paddingTop) + parseFloat(metrics.paddingBottom);
      expect(
        metrics.rowHeight,
        `${name} mobile row must fit the title line box plus padding`,
      ).toBeGreaterThanOrEqual(lineBox + padBlock - 0.5);
    }
  }
  for (const key of [
    'paddingTop',
    'paddingBottom',
    'paddingLeft',
    'borderRadius',
    'gap',
    'activeBackground',
    'titleFontSize',
    'titleLineHeight',
    'titleOverflow',
    'slotWidth',
    'slotHeight',
    'slotPosition',
    'dotWidth',
    'dotHeight',
    'dotColor',
  ] as const) {
    expect(managed[key], `row geometry parity: ${key}`).toEqual(daemon[key]);
  }
}

// Cold dev-server boot: the first navigation transforms the whole app graph
// and can outrun the app's own 15s boot watchdog (observed on this host under
// parallel load). Warm the module graph once with reload retries so every
// measured cell boots against a warm server; the watchdog fallback itself is
// product behavior and is not modified.
test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(240_000);
  const baseURL = resolveBaseURL(testInfo);
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 1280, height: 800 },
  });
  try {
    const page = await context.newPage();
    const scenario = parityDaemonScenario();
    const daemon = await installScenario(page, scenario, baseURL);
    await freezeWallClock(page);
    let booted = false;
    for (let attempt = 0; attempt < 3 && !booted; attempt += 1) {
      await page.goto(`/session/${scenario.sessionId}?theme=dark`);
      try {
        await page.waitForSelector(
          '[data-web-shell-root]:not([data-web-shell-gate])',
          { timeout: 45_000 },
        );
        booted = true;
      } catch {
        // Watchdog fallback: the graph is transformed now; reload boots fast.
      }
    }
    expect(booted, 'dev-server warmup must boot the app').toBe(true);
    await completeReplay(
      page,
      daemon,
      scenario.sessionId,
      scenario.events.length,
    );
  } finally {
    await context.close();
  }
});

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    const mobile = viewport.name === 'mobile';
    test(`sidebar row parity ${viewport.name} ${theme}`, async ({
      browser,
    }, testInfo) => {
      const baseURL = resolveBaseURL(testInfo);
      const contextOptions = mobile
        ? {
            ...devices['iPhone 13'],
            viewport: { width: viewport.width, height: viewport.height },
          }
        : { viewport: { width: viewport.width, height: viewport.height } };

      // ---- Daemon consumer: the real app + shared mock daemon ----
      const daemonContext = await browser.newContext({
        ...contextOptions,
        baseURL,
        reducedMotion: 'reduce',
      });
      let daemonMetrics: Awaited<ReturnType<typeof rowMetrics>>;
      let daemonMobileActionHeight: number | null = null;
      try {
        const page = await daemonContext.newPage();
        const scenario = parityDaemonScenario();
        const daemon = await installScenario(page, scenario, baseURL);
        await gotoSession(page, scenario, daemon, theme);
        let sidebar: Locator;
        if (mobile) {
          await page.getByRole('button', { name: 'Toggle menu' }).tap();
          const drawer = page.getByRole('dialog', {
            name: 'Workspace sidebar',
          });
          sidebar = drawer.getByRole('complementary', {
            name: 'Workspace sidebar',
          });
        } else {
          sidebar = page.getByRole('complementary', {
            name: 'Workspace sidebar',
          });
        }
        await expect(sidebar).toBeVisible();
        const runningTitle = sidebar
          .locator('[data-web-shell-session-title]')
          .filter({ hasText: PARITY_TITLE });
        await expect(runningTitle).toHaveCount(1);
        const runningRow = runningTitle.locator('..');
        await expect(
          runningRow.locator('[data-web-shell-session-running]'),
        ).toBeVisible();
        const idleRow = sidebar
          .locator('[data-web-shell-session-title]')
          .filter({ hasText: IDLE_TITLE })
          .locator('..');
        await expect(
          idleRow.locator('[data-web-shell-session-running]'),
        ).toHaveCount(0);
        if (!mobile) {
          await expect(runningRow).toHaveAttribute('aria-current', 'page');
        }
        daemonMetrics = await rowMetrics(runningRow);
        await captureScreenshot(
          page,
          `sidebar-parity-daemon-${viewport.name}-${theme}`,
        );
        if (!mobile) {
          await runningRow.hover();
          await expectStaticDesktopTitle(runningTitle);
          const tooltip = page
            .getByRole('dialog')
            .filter({ hasText: PARITY_TITLE });
          await expect(tooltip.first()).toBeVisible();
          await idleRow.click();
          await expect(idleRow).toHaveAttribute('aria-current', 'page');
        } else {
          // D3: the action-sheet form skips title measurement even on focus.
          await runningRow.focus();
          await expect(runningRow).toBeFocused();
          expect(
            await runningTitle.evaluate(
              (title) =>
                title.firstElementChild!.scrollWidth - title.clientWidth,
            ),
          ).toBeGreaterThan(0);
          expect(
            await runningTitle.evaluate((title) =>
              (title as HTMLElement).style.getPropertyValue(
                '--session-title-scroll-distance',
              ),
            ),
          ).toBe('');
          await expect(runningTitle).not.toHaveAttribute(
            'data-web-shell-title-overflow',
            '',
          );
          // D5 witness: the touch row carries the 36px More-actions button
          // that makes its content-dependent height exceed the Managed row.
          const daemonAction = runningRow.getByRole('button', {
            name: 'More actions',
          });
          await expect(daemonAction).toBeVisible();
          daemonMobileActionHeight =
            (await daemonAction.boundingBox())?.height ?? null;
          // D4: selection navigates; the drawer chrome is not compared.
          await idleRow.tap();
          await expect(page).toHaveURL(/\/session\/parity-idle/);
        }
      } finally {
        await daemonContext.close();
      }

      // ---- Managed consumer: the real host-slot shell + mocked Java API ----
      const managedContext = await browser.newContext({
        ...contextOptions,
        baseURL,
        reducedMotion: 'reduce',
      });
      try {
        const page = await managedContext.newPage();
        await installManagedParityBackend(page);
        await freezeWallClock(page);
        await page.goto(
          `/e2e/fixtures/sidebar-parity-managed.html?theme=${theme}&session=parity-running`,
        );
        const shellRoot = page.locator('[data-web-shell-root]');
        await expect(shellRoot).toBeVisible();
        const rootClass = (await shellRoot.getAttribute('class')) ?? '';
        expect(rootClass.split(/\s+/).includes('dark')).toBe(theme === 'dark');
        const nav = page.locator('#host-nav-slot');
        if (mobile) {
          expect(await page.evaluate(() => window.innerWidth)).toBe(
            viewport.width,
          );
          expect(
            await page.evaluate(() => matchMedia('(max-width: 480px)').matches),
          ).toBe(true);
          expect(
            await nav.evaluate((el) => parseFloat(getComputedStyle(el).width)),
          ).toBeCloseTo(viewport.width * 0.85, 0);
        }
        const runningRow = nav.locator(
          '[data-managed-session-id="parity-running"]',
        );
        // The Java provider retries failed reads with setTimeout sleeps.
        // Under the frozen capture clock those sleeps never elapse on their
        // own, so a transient first-read failure would pin the list at
        // "Loading…" forever (observed once under host load). Advance the
        // fake clock while the list is still loading instead of failing.
        for (let attempt = 0; attempt < 6; attempt += 1) {
          if (await runningRow.isVisible()) break;
          await page.clock.runFor(10_000);
        }
        await expect(runningRow).toBeVisible();
        await expect(runningRow).toHaveAttribute('aria-current', 'page');
        await expect(
          runningRow.locator('[data-web-shell-session-running]'),
        ).toBeVisible();
        const idleRow = nav.locator('[data-managed-session-id="parity-idle"]');
        await expect(
          idleRow.locator('[data-web-shell-session-running]'),
        ).toHaveCount(0);
        const managedMetrics = await rowMetrics(runningRow);
        expectGeometryParity(daemonMetrics, managedMetrics, {
          strictRowHeight: !mobile,
        });
        let managedMobileActionHeight: number | null = null;
        if (mobile) {
          // D5 witness: the Managed row always renders the shared
          // sessionActionButton dropdown trigger; its smaller touch sizing
          // (vs the Daemon 36px More-actions button) is what makes the two
          // content-dependent row heights differ.
          const managedAction = runningRow.locator('button');
          await expect(managedAction).toHaveCount(1);
          managedMobileActionHeight =
            (await managedAction.boundingBox())?.height ?? null;
        }
        await testInfo.attach(
          `sidebar-parity-metrics-${viewport.name}-${theme}`,
          {
            body: JSON.stringify(
              {
                daemon: daemonMetrics,
                managed: managedMetrics,
                ...(mobile
                  ? {
                      daemonMobileActionHeight,
                      managedMobileActionHeight,
                    }
                  : {}),
              },
              null,
              2,
            ),
            contentType: 'application/json',
          },
        );
        await captureScreenshot(
          page,
          `sidebar-parity-managed-${viewport.name}-${theme}`,
        );
        const runningTitle = runningRow.locator(
          '[data-web-shell-session-title]',
        );
        if (!mobile) {
          const scrollport = nav.locator('nav');
          const runningMenu = runningRow.locator(
            'button[aria-haspopup="menu"]',
          );
          const restingTitleWidth = await runningTitle.evaluate(
            (el) => el.clientWidth,
          );
          const expectTriggerInBounds = async () => {
            expect(await runningTitle.evaluate((el) => el.clientWidth)).toBe(
              restingTitleWidth,
            );
            const bounds = await scrollport.evaluate((el) => {
              const rect = el.getBoundingClientRect();
              return {
                clientWidth: el.clientWidth,
                scrollWidth: el.scrollWidth,
                left: rect.left,
                right: rect.right,
              };
            });
            expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.clientWidth);
            const box = (await runningMenu.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(bounds.left);
            expect(box.x + box.width).toBeLessThanOrEqual(bounds.right + 0.01);
            expect(
              await runningMenu.evaluate(
                (el, [x, y]) => el.contains(document.elementFromPoint(x, y)),
                [box.x + box.width - 2, box.y + box.height / 2] as [
                  number,
                  number,
                ],
              ),
            ).toBe(true);
          };
          await runningRow.hover();
          await expectStaticDesktopTitle(runningTitle);
          const tooltip = page
            .getByRole('dialog')
            .filter({ hasText: PARITY_TITLE });
          await expect(tooltip.first()).toBeVisible();
          // Reach the edge directly, without revealing the running row's
          // actions by crossing the middle of the slot first.
          const trigger = (await runningMenu.boundingBox())!;
          await page.mouse.move(
            trigger.x + trigger.width - 2,
            trigger.y + trigger.height / 2,
          );
          await expectTriggerInBounds();
          await page.mouse.move(0, 0);
          await runningMenu.focus();
          await expect(runningMenu).toBeFocused();
          await expectTriggerInBounds();
        } else {
          // The inline Managed mobile row measures on focus (D3 counterpart).
          await runningRow.focus();
          await expect(runningTitle).toHaveAttribute(
            'data-web-shell-title-overflow',
            '',
          );
        }
        if (mobile) {
          await idleRow.tap();
        } else {
          const badge = idleRow.locator('[data-web-shell-pr-badge]');
          const menu = idleRow.locator('button[aria-haspopup="menu"]');
          const before = await badge.boundingBox();
          await idleRow.hover();
          const pr = (await badge.boundingBox())!;
          expect(pr).toEqual(before);
          const trigger = (await menu.boundingBox())!;
          expect(pr.x + pr.width).toBeLessThanOrEqual(trigger.x);
          await idleRow.click();
        }
        await expect(idleRow).toHaveAttribute('aria-current', 'page');
      } finally {
        await managedContext.close();
      }
    });
  }
}
