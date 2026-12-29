import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('mobile sidebar shows custom names unless opted out @smoke', async ({
  page,
  baseURL,
}) => {
  test.slow();
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, { baseURL });
  const name = 'Engineering development environment';
  await page.route('**/brand', (route) => route.fulfill({ json: { name } }));
  await page.setViewportSize({ width: 320, height: 844 });
  const sidebar = page.locator('aside[aria-label="Workspace sidebar"]');
  const label = sidebar
    .locator('[data-web-shell-home-column]')
    .getByText(name, { exact: true });
  const openSidebar = async () => {
    await page.goto(`/session/${scenario.sessionId}?lang=en`);
    await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
    await expect(sidebar.getByTestId('qwen-brand-mark')).toBeVisible();
  };
  await openSidebar();
  await expect(label).toHaveCSS('clip-path', 'none');
  await expect(label).toHaveCSS('text-overflow', 'ellipsis');
  expect(
    await label.evaluate((el) => {
      const row = el.parentElement!;
      const sidebar = row.closest('aside')!;
      const actions = row.lastElementChild!.getBoundingClientRect();
      const bounds = sidebar.getBoundingClientRect();
      return {
        nameTruncated: el.clientWidth > 20 && el.scrollWidth > el.clientWidth,
        rowFits: row.scrollWidth <= row.clientWidth,
        actionsInside:
          actions.left >= bounds.left && actions.right <= bounds.right,
      };
    }),
  ).toEqual({ nameTruncated: true, rowFits: true, actionsInside: true });

  const settings = '/settings?category=UI&scope=user&language=en';
  const toggle = page.getByRole('switch', {
    name: 'Show brand name on mobile',
  });
  await page.goto(settings);
  await expect(toggle).toBeChecked();
  const hitArea = await toggle.evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
    const rect = el.getBoundingClientRect();
    const box = getComputedStyle(el);
    const after = getComputedStyle(el, '::after');
    const width =
      rect.width -
      parseFloat(box.borderLeftWidth) -
      parseFloat(box.borderRightWidth) -
      parseFloat(after.left) -
      parseFloat(after.right);
    const height =
      rect.height -
      parseFloat(box.borderTopWidth) -
      parseFloat(box.borderBottomWidth) -
      parseFloat(after.top) -
      parseFloat(after.bottom);
    const hits = (x: number, y: number) => {
      const target = document.elementFromPoint(x, y);
      return target !== null && (target === el || el.contains(target));
    };
    return {
      width,
      height,
      hitTop: hits(rect.left + rect.width / 2, rect.top - 12.5),
      hitBottom: hits(rect.left + rect.width / 2, rect.bottom + 12.5),
    };
  });
  expect(hitArea.width).toBeGreaterThanOrEqual(44);
  expect(hitArea.height).toBeGreaterThanOrEqual(44);
  expect(hitArea.hitTop).toBe(true);
  expect(hitArea.hitBottom).toBe(true);
  await toggle.tap();
  await page.reload();
  await expect(toggle).not.toBeChecked();
  await openSidebar();
  await expect(label).toHaveCSS('clip-path', 'inset(50%)');
  expect(
    await label.evaluate((el) => {
      const style = getComputedStyle(el);
      const { width, height } = el.getBoundingClientRect();
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        width <= 1 &&
        height <= 1
      );
    }),
  ).toBe(true);
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(label).toHaveCSS('clip-path', 'none');
  expect(
    await label.evaluate((el) => {
      const style = getComputedStyle(el);
      const { width, height } = el.getBoundingClientRect();
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        width > 20 &&
        height > 0
      );
    }),
  ).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(settings);
  await toggle.tap();
  await openSidebar();
  await expect(label).toHaveCSS('clip-path', 'none');
});

test('mobile appearance aligns the five controls and fills the mode row @smoke', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/settings?category=UI&scope=user&language=zh-CN');
  const area = page.locator('[data-web-shell-appearance]');
  await expect(area).toBeVisible();
  for (const width of [390, 320, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const controls = await area
      .locator('[data-appearance-picker], div:has(> input[type="color"])')
      .evaluateAll((items) =>
        items.map((item) => {
          const { left, width, height } = item.getBoundingClientRect();
          return { left, width, height };
        }),
      );
    expect(controls).toHaveLength(5);
    for (const control of controls) {
      expect(control.left).toBeCloseTo(controls[0].left, 0);
      expect(control.width).toBeCloseTo(controls[0].width, 0);
      expect(control.height).toBeGreaterThanOrEqual(44);
    }
    const group = area.getByRole('group', { name: '颜色模式' });
    const buttons = await group.getByRole('button').evaluateAll((items) =>
      items.map((button) => {
        const { width, top, right } = button.getBoundingClientRect();
        return { width, top, right };
      }),
    );
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button.width).toBeCloseTo(buttons[0].width, 0);
      expect(button.top).toBe(buttons[0].top);
    }
    const row = await group.evaluate((el) => {
      const { right, width } = el.getBoundingClientRect();
      return { right, width };
    });
    expect(buttons[2].right).toBeCloseTo(row.right, 0);
    if (width === 320) expect(controls[0].width).toBeCloseTo(row.width, 0);
    else expect(controls[0].width).toBeLessThan(row.width);
    expect(
      await area.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
});
