/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  createPrAttentionActivity,
  createPrBinding,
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
  session.prs = [createPrBinding(23377, createPrAttentionActivity())];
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

type RowBaseline = {
  rowX: number;
  titleX: number;
  tagX?: number;
  tagY?: number;
};

async function captureRowBaseline(
  row: Locator,
  backgroundTag?: Locator,
): Promise<RowBaseline> {
  const rowBox = await row.boundingBox();
  const titleBox = await row.locator('[data-desktop-title]').boundingBox();
  if (!rowBox || !titleBox) throw new Error('Row or title is not laid out.');
  const tagBox = backgroundTag ? await backgroundTag.boundingBox() : null;
  return {
    rowX: rowBox.x,
    titleX: titleBox.x,
    tagX: tagBox?.x,
    tagY: tagBox?.y,
  };
}

async function expectExposed(locator: Locator) {
  await expect(locator).toBeVisible();
  await expect(locator).toBeInViewport({ ratio: 1 });
  const exposed = await locator.evaluate((el) => {
    const { left, right, y, height } = el.getBoundingClientRect();
    let opacityChainVisible = el.checkVisibility({ opacityProperty: true });
    for (
      let node: Element | null = el;
      node && opacityChainVisible;
      node = node.parentElement
    ) {
      opacityChainVisible =
        Number.parseFloat(getComputedStyle(node).opacity) > 0;
    }
    return (
      opacityChainVisible &&
      [left + 2, (left + right) / 2, right - 2].every((x) =>
        el.contains(document.elementFromPoint(x, y + height / 2)),
      )
    );
  });
  expect(exposed).toBe(true);
}

async function expectStableTitle(row: Locator, baseline: RowBaseline) {
  const title = row.locator('[data-desktop-title]');
  await expectExposed(title);
  const titleBox = (await title.boundingBox())!;
  expect(titleBox.width).toBeGreaterThanOrEqual(48);
  expect(titleBox.x).toBeCloseTo(baseline.titleX, 0);
  expect((await row.boundingBox())!.x).toBeCloseTo(baseline.rowX, 0);
}

async function expectVisibleFocusRing(locator: Locator) {
  await expect(locator).toBeFocused();
  await expect
    .poll(
      () =>
        locator.evaluate((el) => {
          if (!el.matches(':focus-visible')) return false;
          const style = getComputedStyle(el);
          const color = style.outlineColor;
          const slashAlpha = color.match(/\/\s*([\d.]+)(%?)\s*\)$/);
          const commaAlpha = color.match(/^rgba\([^)]*,\s*([\d.]+)\)$/);
          const alpha = commaAlpha
            ? Number.parseFloat(commaAlpha[1]!)
            : slashAlpha
              ? Number.parseFloat(slashAlpha[1]!) /
                (slashAlpha[2] === '%' ? 100 : 1)
              : 1;
          return (
            style.outlineStyle !== 'none' &&
            Number.parseFloat(style.outlineWidth) > 0 &&
            color !== 'transparent' &&
            alpha > 0
          );
        }),
      { message: 'Focused control must paint a visible focus indicator' },
    )
    .toBe(true);
}

async function expectMoreRevealed(row: Locator, more: Locator) {
  await expectVisibleFocusRing(more);
  await expect(more).toBeInViewport({ ratio: 1 });
  await expect(row.locator('div[class*="sessionActions"]')).toHaveCSS(
    'opacity',
    '1',
  );
  await expect
    .poll(
      () =>
        more.evaluate((el) => {
          if (!el.checkVisibility({ opacityProperty: true })) return false;
          for (let node: Element | null = el; node; node = node.parentElement) {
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
}

async function expectKeyboardReveal(
  page: Page,
  row: Locator,
  zh: boolean,
  baseline: RowBaseline,
  options: {
    backgroundTag?: Locator;
    first?: 'pr' | 'menu';
  } = {},
) {
  const badge = row.locator('[data-web-shell-pr-badge]');
  const more = row.getByRole('button', {
    name: zh ? '更多操作' : 'More actions',
  });
  const expectRevealed = async () => {
    await expectMoreRevealed(row, more);
    await expectStableTitle(row, baseline);
    if (options.backgroundTag) {
      await expectExposed(options.backgroundTag);
      const tagBox = (await options.backgroundTag.boundingBox())!;
      expect(tagBox.x).toBeCloseTo(baseline.tagX!, 0);
      expect(tagBox.y).toBeCloseTo(baseline.tagY!, 0);
    }
  };
  await row.press('Tab');
  if (options.first === 'menu') {
    await expectRevealed();
  } else {
    await expectVisibleFocusRing(badge);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
    await expectRevealed();
  }
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('menuitem', { name: zh ? '重命名' : 'Rename' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();
  await expectRevealed();
  if (options.first === 'menu') {
    await page.keyboard.press('Tab');
    await expectVisibleFocusRing(badge);
    await page.keyboard.press('Escape');
  }
}

for (const [width, lang, dir, theme] of [
  [260, 'en', 'ltr', 'dark'],
  [300, 'zh-CN', 'rtl', 'light'],
  [360, 'en', 'ltr', 'light'],
  [420, 'en', 'ltr', 'dark'],
] as const) {
  test(`Tab from background PR to session menu at ${width}px (${lang}, ${dir}, ${theme})${width === 360 ? ' @smoke' : ''}`, async ({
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
    const baseline = await captureRowBaseline(row, backgroundTag);
    await expectKeyboardReveal(page, row, zh, baseline, { backgroundTag });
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
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await sidebar.evaluate((el, direction) => {
      el.setAttribute('dir', direction);
    }, dir);
    await expect(tag).toBeVisible();
    const baseline = await captureRowBaseline(row, tag);
    await expectStableTitle(row, baseline);
    await expectExposed(tag);
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await expectKeyboardReveal(page, row, false, baseline, {
      backgroundTag: tag,
      first: 'menu',
    });
  }
});

test.describe('touch drawer', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 900 } });
  test('tapping the PR shows both blockers and background activity without hover @smoke', async ({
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

  test('tapping the PR shows concurrent background activity without hover @smoke', async ({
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

test('focus ring check treats opaque rgb colors with zero blue channel as visible', async ({
  page,
}) => {
  await page.setContent(
    '<button id="ring" style="outline: 2px solid rgb(0, 0, 0); outline-offset: 2px">ring</button>',
  );
  await page.keyboard.press('Tab');
  await expectVisibleFocusRing(page.locator('#ring'));
});
