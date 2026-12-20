import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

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
