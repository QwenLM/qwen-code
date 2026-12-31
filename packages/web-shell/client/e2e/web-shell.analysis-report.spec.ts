import { expect, test } from './utils/test';
import {
  applyTextFilter,
  openDaemonTable,
} from './web-shell.table-controls.fixtures';

test('@smoke keeps the report draft and frozen chart across dock and drawer layouts', async ({
  page,
  baseURL,
}) => {
  await openDaemonTable(page, baseURL!, { width: 1440, height: 900 });
  await applyTextFilter(
    page,
    'Filter Region',
    'markdown-table-text-filter-1',
    'Berlin',
  );
  const panel = page.locator('[data-web-shell-analysis-panel]');
  const openPanel = async () => {
    await page.locator('[data-web-shell-table-chart-trigger]').click();
    await page.locator('[data-web-shell-analysis-open]').click();
    await expect(panel).toHaveAttribute(
      'data-web-shell-analysis-panel',
      'dock',
    );
  };
  await openPanel();
  const report = panel.locator('[data-web-shell-analysis-report]');
  const toggle = report.getByRole('button', { name: 'Analysis report' });
  const table = report.getByLabel('Table sample');
  const chart = report.getByLabel('Chart snapshot');
  const note = report.getByLabel('Conclusion');
  const preview = report.getByRole('button', { name: 'Local preview' });
  const doc = report.frameLocator('iframe').frameLocator('iframe');
  await toggle.click();
  await table.check();
  await chart.check();
  await panel.getByRole('button', { name: 'Line', exact: true }).click();
  await note.fill('Keep this finding');
  await preview.click();
  await expect(doc.locator('svg rect')).toHaveCount(2);

  for (const [width, layout] of [
    [960, 'drawer'],
    [1440, 'dock'],
  ] as const) {
    await note.focus();
    await page.setViewportSize({ width, height: 900 });
    await expect(panel).toHaveAttribute(
      'data-web-shell-analysis-panel',
      layout,
    );
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(note).toHaveValue('Keep this finding');
    await expect(table).toBeChecked();
    await expect(chart).toBeChecked();
    await expect(doc.locator('body')).toContainText('Keep this finding');
    await expect(doc.locator('svg rect')).toHaveCount(2);
  }

  await note.fill('Updated finding');
  await expect(report.locator('iframe')).toHaveCount(0);
  await preview.click();
  await expect(doc.locator('body')).toContainText('Updated finding');
  await expect(doc.locator('svg rect')).toHaveCount(2);
  await panel.locator('[data-web-shell-analysis-close]').click();
  await openPanel();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(note).toHaveValue('');
  await expect(table).not.toBeChecked();
  await expect(chart).not.toBeChecked();
  await expect(preview).toBeDisabled();
});
