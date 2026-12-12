import { expect, test } from '@playwright/test';
import { routeManagedTrajectoryApi } from './managed-trajectory.fixtures';

test('Managed trajectory drill-in detail on touch @smoke', async ({
  page,
}, testInfo) => {
  const unexpected = await routeManagedTrajectoryApi(page);
  await page.goto('/e2e/fixtures/managed-trajectory.html?session=s1');
  const panel = page.getByTestId('trajectory-panel');
  await expect(panel).toContainText('3.0s');
  await expect(panel.getByTestId('trajectory-executions')).toContainText(
    'glob',
  );

  await panel.getByRole('row', { name: /read_file/ }).tap();
  const detail = page.getByTestId('trajectory-detail');
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('Read note.txt');
  expect(unexpected).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath('managed-trajectory-mobile-detail.png'),
    fullPage: false,
  });
});
