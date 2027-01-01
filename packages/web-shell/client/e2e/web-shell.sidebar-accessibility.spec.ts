/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createSessionListDensityScenario,
  LONG_SESSION_TITLE,
} from './utils/sessionListDensityFixture';
import {
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

async function openBackgroundSession(
  page: Page,
  info: TestInfo,
  theme: 'light' | 'dark',
  lang = 'en',
  options: { hasActivePrompt?: boolean; detailed?: boolean } = {},
) {
  const scenario = createSessionListDensityScenario();
  const session = scenario.sessions[0]!;
  session.hasRunningBackgroundTasks = true;
  session.hasActivePrompt = options.hasActivePrompt ?? false;
  session.prs = [
    {
      number: 23377,
      url: 'https://github.com/QwenLM/qwen-code/pull/23377',
      state: 'open',
      activity: {
        observedAt: new Date().toISOString(),
        checks: 'failing',
        failingChecks: ['CI'],
        reviewDecision: 'changes_requested',
      },
    },
  ];
  if (options.detailed) {
    await page.addInitScript(() => {
      window.localStorage.setItem('web-shell:session-layout', 'detailed');
    });
  }
  const daemon = await installScenario(page, scenario, resolveBaseURL(info));
  await gotoSession(page, scenario, daemon, theme, { lang });
  const sidebar = page
    .getByRole('complementary')
    .filter({ hasText: LONG_SESSION_TITLE });
  const row = sidebar
    .locator('[role="button"]')
    .filter({ hasText: LONG_SESSION_TITLE });
  return { sidebar, row, badge: row.locator('[data-web-shell-pr-badge]') };
}

for (const [width, lang, dir, theme] of [
  [260, 'en', 'ltr', 'dark'],
  [300, 'zh-CN', 'rtl', 'light'],
  [360, 'en', 'ltr', 'light'],
  [420, 'en', 'ltr', 'dark'],
] as const) {
  test(`Tab from background PR to session menu at ${width}px (${lang}, ${dir}, ${theme})`, async ({
    page,
  }, info) => {
    const { sidebar, row, badge } = await openBackgroundSession(
      page,
      info,
      theme,
      lang,
    );
    await sidebar.evaluate(
      (el, options) => {
        el.setAttribute('dir', options.dir);
        el.style.setProperty('--web-shell-sidebar-width', `${options.width}px`);
      },
      { dir, width },
    );
    await expect(sidebar).toHaveCSS('width', `${width}px`);
    const zh = lang === 'zh-CN';
    const background = zh ? '后台任务运行中' : 'Background tasks running';
    const checks = zh ? '检查失败（1）' : 'Checks failing (1)';
    const review = zh ? '需要修改' : 'Changes requested';
    await expect(badge).toHaveAccessibleName(
      `${zh ? '合并请求' : 'Pull Request'} #23377 · ${checks} · ${review}`,
    );
    const name = (await row.ariaSnapshot()).split('\n')[0]!;
    for (const cue of [
      LONG_SESSION_TITLE,
      background,
      '#23377',
      checks,
      review,
    ]) {
      expect(name.split(cue), cue).toHaveLength(2);
    }
    const backgroundTag = row.locator(
      '[data-web-shell-session-background-tag]',
    );
    await expect(backgroundTag).toBeVisible();
    await expect(backgroundTag).toHaveAttribute(
      'data-web-shell-session-background-tag',
      'background-only',
    );
    for (const signal of ['ci', 'changes_requested']) {
      const icon = badge.locator(`[data-pr-signal="${signal}"]`);
      await expect(icon).toBeVisible();
      await expect(icon).toBeInViewport({ ratio: 1 });
    }
    const initialX = (await row.boundingBox())!.x;
    const title = row.locator('[data-desktop-title]');
    const expectStableTitle = async () => {
      await expect(title).toBeVisible();
      await expect(title).toBeInViewport({ ratio: 1 });
      const exposed = await title.evaluate((el) => {
        const { left, right, y, height } = el.getBoundingClientRect();
        return (
          el.checkVisibility({ opacityProperty: true }) &&
          [left + 2, (left + right) / 2, right - 2].every((x) =>
            el.contains(document.elementFromPoint(x, y + height / 2)),
          )
        );
      });
      expect(exposed).toBe(true);
      expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(48);
      expect((await row.boundingBox())!.x).toBeCloseTo(initialX, 0);
    };
    await row.press('Tab');
    await expect(badge).toBeFocused();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
    const more = row.getByRole('button', {
      name: zh ? '更多操作' : 'More actions',
    });
    const expectMoreRevealed = async () => {
      await expect(more).toBeFocused();
      await expect(more).toBeInViewport({ ratio: 1 });
      await expect
        .poll(
          () =>
            more.evaluate((el) => {
              if (!el.checkVisibility({ opacityProperty: true })) return false;
              for (
                let node: Element | null = el;
                node;
                node = node.parentElement
              ) {
                if (Number.parseFloat(getComputedStyle(node).opacity) === 0) {
                  return false;
                }
              }
              const rect = el.getBoundingClientRect();
              const hit = document.elementFromPoint(
                rect.left + rect.width / 2,
                rect.top + rect.height / 2,
              );
              return hit !== null && el.contains(hit);
            }),
          { message: 'Focused session menu must be visibly revealed' },
        )
        .toBe(true);
    };
    await expectMoreRevealed();
    await expectStableTitle();
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('menuitem', { name: zh ? '重命名' : 'Rename' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toBeHidden();
    await expectMoreRevealed();
    await expectStableTitle();
  });
}

test('detailed row keeps its title beside the concurrent background tag', async ({
  page,
}, info) => {
  const { sidebar, row } = await openBackgroundSession(
    page,
    info,
    'dark',
    'en',
    { hasActivePrompt: true, detailed: true },
  );
  await sidebar.evaluate((el) => {
    el.style.setProperty('--web-shell-sidebar-width', '360px');
  });
  await expect(sidebar).toHaveCSS('width', '360px');
  const tag = row.locator('[data-web-shell-session-background-tag]');
  await expect(tag).toHaveAttribute(
    'data-web-shell-session-background-tag',
    'concurrent',
  );
  await expect(tag).toHaveText('+BG');
  await expect(tag).toHaveAccessibleName('Background tasks also running');
  const name = (await row.ariaSnapshot()).split('\n')[0]!;
  for (const cue of [
    LONG_SESSION_TITLE,
    'Background tasks also running',
    '#23377',
  ]) {
    expect(name.split(cue), cue).toHaveLength(2);
  }
  for (const dir of ['ltr', 'rtl']) {
    await sidebar.evaluate((el, direction) => {
      el.setAttribute('dir', direction);
    }, dir);
    await expect(tag).toBeVisible();
    const title = row.locator('[data-desktop-title]');
    await expect(title).toBeVisible();
    await expect(title).toBeInViewport({ ratio: 1 });
    expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(48);
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  }
});

test.describe('touch drawer', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 900 } });
  test('tapping the PR shows both blockers and background activity without hover', async ({
    page,
  }, info) => {
    const { row, badge } = await openBackgroundSession(page, info, 'light');
    await page.getByRole('button', { name: 'Toggle menu' }).tap();
    await expect(
      row.locator('[data-web-shell-session-status-icon="background"]'),
    ).toBeVisible();
    await badge.tap();
    const sheet = page.getByRole('dialog', { name: LONG_SESSION_TITLE });
    for (const text of [
      'Checks failing (1)',
      'CI',
      'Changes requested',
      'Background tasks running',
    ]) {
      await expect(sheet.getByText(text, { exact: true })).toBeVisible();
    }
  });

  test('tapping the PR shows concurrent background activity without hover', async ({
    page,
  }, info) => {
    const { row, badge } = await openBackgroundSession(
      page,
      info,
      'light',
      'en',
      { hasActivePrompt: true },
    );
    await page.getByRole('button', { name: 'Toggle menu' }).tap();
    const tag = row.locator('[data-web-shell-session-background-tag]');
    await expect(tag).toHaveAttribute(
      'data-web-shell-session-background-tag',
      'concurrent',
    );
    await expect(tag).toHaveAccessibleName('Background tasks also running');
    await expect(tag).toBeVisible();
    const name = (await row.ariaSnapshot()).split('\n')[0]!;
    expect(name.split('Background tasks also running')).toHaveLength(2);
    await badge.tap();
    const sheet = page.getByRole('dialog', { name: LONG_SESSION_TITLE });
    await expect(
      sheet.locator('[data-web-shell-session-details-concurrent-bg]'),
    ).toHaveText('Main chat running · Background tasks running');
    for (const text of ['Checks failing (1)', 'CI', 'Changes requested']) {
      await expect(sheet.getByText(text, { exact: true })).toBeVisible();
    }
  });
});
