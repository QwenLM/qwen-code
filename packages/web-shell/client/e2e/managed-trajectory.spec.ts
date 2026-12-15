import { expect, test } from '@playwright/test';
import { routeManagedTrajectoryApi } from './managed-trajectory.fixtures';

for (const width of [1280, 390]) {
  test(`Managed trajectory reuses the daemon panel at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const unexpected = await routeManagedTrajectoryApi(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/e2e/fixtures/managed-trajectory.html?session=s1');

    const panel = page.getByTestId('trajectory-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(
      'Read note.txt and tell me what it says.',
    );
    await expect(panel).toContainText("I'll read the note.");
    await expect(panel).toContainText('The note says hello.');
    // Executor-measured tool duration joined from the activity projection.
    await expect(panel).toContainText('3.0s');

    // Recorded activity start times and model statistics feed the shared
    // overview and waterfall, so Managed rows plot real spans and request rows.
    await expect(panel.getByTestId('trajectory-overview')).toBeVisible();
    await expect(panel.getByTestId('trajectory-overview')).not.toContainText(
      'Recorded durations have no start time',
    );
    const cells = panel.getByTestId('trajectory-waterfall-cell');
    expect(await cells.count()).toBeGreaterThanOrEqual(1);
    if (width >= 760) {
      await expect(
        panel.getByTestId('trajectory-waterfall-span').first(),
      ).toBeVisible();
    }

    // Live tool execution from the event stream.
    const executions = panel.getByTestId('trajectory-executions');
    await expect(executions).toContainText('glob');

    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`managed-trajectory-${width}.png`),
      fullPage: false,
    });
  });

  test(`Managed trajectory detail inspector at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    const unexpected = await routeManagedTrajectoryApi(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/e2e/fixtures/managed-trajectory.html?session=s1');
    const panel = page.getByTestId('trajectory-panel');
    await expect(panel).toContainText('3.0s');

    await panel.getByRole('row', { name: /read_file/ }).click();
    const detail = page.getByTestId('trajectory-detail');
    await expect(detail).toBeVisible();
    await expect(detail).toContainText('Read note.txt');
    await expect(detail).toContainText('3.0s');
    expect(unexpected).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`managed-trajectory-detail-${width}.png`),
      fullPage: false,
    });
  });

  test(`Managed trajectory filters at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    const unexpected = await routeManagedTrajectoryApi(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/e2e/fixtures/managed-trajectory.html?session=s1');
    const panel = page.getByTestId('trajectory-panel');
    await expect(panel).toContainText('3.0s');

    const search = panel.getByRole('searchbox', {
      name: 'Search loaded records…',
    });
    await search.fill('Read note');
    await expect(panel).toContainText('2 matches');
    await search.fill('');

    await panel.getByRole('button', { name: 'Filter', exact: true }).click();
    await page.getByRole('radio', { name: 'Tools' }).check();
    await expect(
      panel.getByRole('button', { name: 'Filter · 1 active' }),
    ).toBeVisible();
    const rows = panel.getByTestId('trajectory-rows').getByRole('row');
    // Turn header + the matching tool row + its request parent + the user row
    // kept as context; the executions strip's own grid is outside this
    // container.
    await expect(rows).toHaveCount(4);
    await expect(panel).not.toContainText("I'll read the note.");
    expect(unexpected).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`managed-trajectory-filter-${width}.png`),
      fullPage: false,
    });
  });
}
