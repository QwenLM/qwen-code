/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createSessionListDensityScenario,
  LONG_SESSION_TITLE,
} from './utils/sessionListDensityFixture';
import {
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

for (const background of [true, false]) {
  test(`compact PR signals stay reachable with long counts (background: ${background})`, async ({
    page,
  }, testInfo) => {
    const scenario = createSessionListDensityScenario();
    const session = scenario.sessions[0]!;
    session.hasRunningBackgroundTasks = background;
    if (background) session.activeWorkState = 'active';
    const pr = session.prs![0]!;
    const now = new Date().toISOString();
    pr.activity = {
      observedAt: now,
      commentsObservedAt: now,
      mergeable: 'conflicting',
      checks: 'failing',
      failingChecks: ['CI'],
      failingChecksTotal: 1234,
      reviewDecision: 'changes_requested',
      unresolvedReviewThreads: 10_000,
      unresolvedReviewThreadsTruncated: true,
    };
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await gotoSession(page, scenario, daemon, 'dark');
    const sidebar = page.getByRole('complementary', {
      name: 'Workspace sidebar',
    });
    const title = sidebar.locator('[data-web-shell-session-title]');
    const row = title.locator('..');
    const badge = row.locator('[data-web-shell-pr-badge]');
    await expect(badge).toContainText('#52484');
    pr.activity.latestComment = {
      id: 'review-1',
      createdAt: now,
      author: 'octocat',
    };
    await page.reload();
    await expect(badge.locator('[data-pr-signal="comment"]')).toBeVisible();
    await expect(badge).toHaveAccessibleName(
      /#52484.*Checks failing \(1234\).*10000.*Changes requested/,
    );
    await expect(badge.locator('[data-pr-signal="ci"]')).toHaveText('1234');
    await expect(
      badge.locator('[data-pr-signal="unresolved_threads"]'),
    ).toHaveText('10000+');
    for (const dir of ['ltr', 'rtl']) {
      await sidebar.evaluate((el, value) => el.setAttribute('dir', value), dir);
      for (const width of [260, 300, 327, 360, 366, 420, 520]) {
        await sidebar.evaluate((el, px) => {
          el.style.setProperty('--web-shell-sidebar-width', `${px}px`);
        }, width);
        await expect(sidebar).toHaveCSS('width', `${width}px`);
        expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(48);
        expect(
          await row.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBe(0);
        await title.hover();
        await row
          .getByRole('button', { name: 'More actions' })
          .click({ trial: true });
        for (const kind of [
          'conflict',
          'ci',
          'unresolved_threads',
          'changes_requested',
          'comment',
        ]) {
          await badge
            .locator(`[data-pr-signal="${kind}"]`)
            .click({ trial: true });
        }
      }
    }
  });
}

for (const variant of ['background', 'approval'] as const) {
  test(`compact tree PR rows keep the title beside in-flow controls (${variant})`, async ({
    page,
  }, testInfo) => {
    const scenario = createSessionListDensityScenario();
    const session = scenario.sessions[0]!;
    const now = new Date().toISOString();
    if (variant === 'background') {
      session.hasRunningBackgroundTasks = true;
      session.activeWorkState = 'active';
    } else {
      session.isWaitingForPermission = true;
    }
    const pr = session.prs![0]!;
    pr.activity = {
      observedAt: now,
      commentsObservedAt: now,
      mergeable: 'conflicting',
      checks: 'failing',
      failingChecks: ['CI'],
      failingChecksTotal: 1234,
      reviewDecision: 'changes_requested',
      unresolvedReviewThreads: 10_000,
      unresolvedReviewThreadsTruncated: true,
    };
    const childSpecs =
      variant === 'approval'
        ? [
            { id: 'density-child-1', waiting: true },
            { id: 'density-child-2', waiting: true },
            { id: 'density-child-3', waiting: false },
          ]
        : [{ id: 'density-child', waiting: false }];
    for (const child of childSpecs) {
      scenario.sessions.push({
        sessionId: child.id,
        workspaceCwd: session.workspaceCwd,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        displayName: `Child session ${child.id}`,
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: child.waiting,
        parentSessionId: session.sessionId,
      });
    }
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await gotoSession(page, scenario, daemon, 'dark');
    const sidebar = page.getByRole('complementary', {
      name: 'Workspace sidebar',
    });
    const title = sidebar
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: LONG_SESSION_TITLE });
    const row = title.locator('..');
    const toggle = row.locator('[data-web-shell-session-tree-count]');
    const badge = row.locator('[data-web-shell-pr-badge]');
    await expect(toggle).toBeVisible();
    await expect(badge).toContainText('#52484');
    pr.activity.latestComment = {
      id: 'review-1',
      createdAt: now,
      author: 'octocat',
    };
    await page.reload();
    await expect(badge.locator('[data-pr-signal="comment"]')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const dir of ['ltr', 'rtl']) {
      await sidebar.evaluate((el, value) => el.setAttribute('dir', value), dir);
      for (const width of [260, 300, 360, 420, 520]) {
        await sidebar.evaluate((el, px) => {
          el.style.setProperty('--web-shell-sidebar-width', `${px}px`);
        }, width);
        await expect(sidebar).toHaveCSS('width', `${width}px`);
        expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(
          width >= 360 ? 48 : 1,
        );
        if (width === 360 && variant === 'background') {
          expect((await row.boundingBox())!.height).toBeLessThanOrEqual(75);
        }
        await title.hover();
        await toggle.click({ trial: true });
        const more = row.getByRole('button', { name: 'More actions' });
        const moreBox = await more.boundingBox();
        const sidebarBox = await sidebar.boundingBox();
        expect(moreBox!.x).toBeGreaterThanOrEqual(sidebarBox!.x);
        expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(
          sidebarBox!.x + sidebarBox!.width,
        );
        expect(moreBox!.y).toBeGreaterThanOrEqual(sidebarBox!.y);
        expect(moreBox!.y + moreBox!.height).toBeLessThanOrEqual(
          sidebarBox!.y + sidebarBox!.height,
        );
        await more.click({ trial: true });
        for (const kind of [
          'conflict',
          'ci',
          'unresolved_threads',
          'changes_requested',
          'comment',
        ]) {
          await badge
            .locator(`[data-pr-signal="${kind}"]`)
            .click({ trial: true });
        }
      }
    }
  });
}
