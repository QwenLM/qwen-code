import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from './utils/test';
import type { ReportDocumentV1 } from '../components/table-analysis/session-report';
import {
  applyTextFilter,
  openDaemonTable,
} from './web-shell.table-controls.fixtures';

test('@smoke captures only selected snapshots and downloads the exact saved preview', async ({
  page,
  baseURL,
}, info) => {
  const calls: string[] = [];
  page.on('request', (req) => {
    if (/\/session\/[^/]+\/report/.test(req.url())) calls.push(req.method());
  });
  const { scenario, daemon } = await openDaemonTable(page, baseURL!, {
    width: 1440,
    height: 900,
    theme: 'light',
    trusted: true,
  });
  let document: ReportDocumentV1 | null = null;
  const html = '<!doctype html><p>Saved only</p>';
  await page.route(
    `**/session/${scenario.sessionId}/report**`,
    async (route) => {
      const req = route.request();
      if (req.method() === 'PUT') {
        expect(req.postDataJSON().expectedRevision).toBe(0);
        document = { ...req.postDataJSON().document, revision: 1 };
      }
      if (req.method() === 'POST') {
        expect(req.postDataJSON()).toEqual({ expectedRevision: 1 });
        await route.fulfill({ json: { revision: 1, html } });
        return;
      }
      await route.fulfill({
        json: { revision: document?.revision ?? 0, document },
      });
    },
  );
  await applyTextFilter(
    page,
    'Filter Region',
    'markdown-table-text-filter-1',
    'Berlin',
  );
  await page.locator('[data-web-shell-table-chart-trigger]').click();
  await page.locator('[data-web-shell-analysis-open]').click();
  const local = page.locator('[data-web-shell-analysis-report]');
  await local.getByText('Analysis report').click();
  await local.getByLabel('Table sample').check();
  await local.getByLabel('Chart snapshot').check();
  await local.getByLabel('Conclusion').fill('Only Berlin');
  expect(calls).toEqual([]);
  await local.getByText('Add to session report').click();
  const dialog = page.locator('[data-web-shell-session-report]');
  await expect(dialog.getByText(/session’s server/)).toBeVisible();
  await expect(dialog.getByText('Worker')).toBeVisible();
  expect(calls).toEqual(['GET']);
  const title = dialog.getByLabel('Title', { exact: true });
  await title.fill('Berlin report');
  const approval = page.getByTestId('project-hooks-approval-card');
  for (const pendingApproval of [true, false]) {
    scenario.workspaceOverviews[scenario.workspaceCwd] = {
      hooks: {
        pendingApproval,
        pendingApprovalHash: 'changed',
        pendingApprovalHooks: ['New project hook'],
      },
    };
    await daemon.sendEvent({
      v: 1,
      id: pendingApproval ? 4 : 5,
      type: 'settings_reloaded',
      data: { workspaceCwd: scenario.workspaceCwd },
    });
    await expect(approval).toBeVisible({ visible: pendingApproval });
    await expect(dialog).toBeVisible({ visible: !pendingApproval });
  }
  await expect(title).toHaveValue('Berlin report');
  const reloaded = page.waitForResponse(
    `**/session/${scenario.sessionId}/load`,
  );
  await daemon.sendEvent({
    v: 1,
    id: 6,
    type: 'session_messages_deleted',
    originatorClientId: 'peer',
    data: {
      sessionId: scenario.sessionId,
      deletedGroupIds: ['other'],
      deletedPromptIds: ['other'],
    },
  });
  await reloaded;
  await expect(title).toBeEnabled();
  await expect(title).toHaveValue('Berlin report');
  await expect(dialog.locator('section')).toHaveCount(3);
  expect(calls).toEqual(['GET']);
  await dialog.screenshot({ path: info.outputPath('desktop.png') });
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByText(/Saved · v1/)).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Review publication' }),
  ).toHaveCount(0);
  expect(document).toMatchObject({
    title: 'Berlin report',
    blocks: [
      { type: 'table', scope: { actualRows: 2, sourceType: 'Markdown' } },
      {
        type: 'chart',
        image: {
          kind: 'png-data-uri',
          dataUri: expect.stringMatching(/^data:image\/png;base64,iVBOR/),
        },
      },
      { type: 'text', text: 'Only Berlin' },
    ],
  });
  expect(JSON.stringify(document)).not.toMatch(/Tokyo|Gateway|<svg/);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog).toBeVisible();
  await dialog.screenshot({ path: info.outputPath('mobile.png') });
  expect(
    await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await dialog.getByText('Preview saved version').click();
  await expect(dialog.locator('iframe')).toHaveAttribute('sandbox', '');
  await expect(dialog.locator('iframe')).toHaveAttribute('srcdoc', html);
  const download = page.waitForEvent('download');
  await dialog.getByText('Download HTML').click();
  expect(await readFile(await (await download).path(), 'utf8')).toBe(html);
  expect(calls).toEqual(['GET', 'PUT', 'POST']);
  await dialog.locator('[data-slot="dialog-close"]').click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page
    .getByRole('button', { name: 'Session report', exact: true })
    .click();
  await expect(dialog.getByText('Worker')).toBeVisible();
  expect(calls).toEqual(['GET', 'PUT', 'POST', 'GET']);
});

test('@smoke reserves composing Escape for the IME and returns focus on close', async ({
  page,
  baseURL,
}) => {
  const { scenario } = await openDaemonTable(page, baseURL!, {
    width: 1440,
    height: 900,
    trusted: true,
  });
  await page.route(`**/session/${scenario.sessionId}/report`, (route) =>
    route.fulfill({ json: { revision: 0, document: null } }),
  );
  await applyTextFilter(
    page,
    'Filter Region',
    'markdown-table-text-filter-1',
    'Berlin',
  );
  await page.locator('[data-web-shell-table-chart-trigger]').click();
  await page.locator('[data-web-shell-analysis-open]').click();
  const local = page.locator('[data-web-shell-analysis-report]');
  await local.getByText('Analysis report').click();
  const note = local.getByLabel('Conclusion');
  await note.fill('Unsaved panel note');
  await expect(page.locator('[data-table-add]')).toHaveCount(1);
  const composer = page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .first();
  await composer.press('!');
  await expect(page.locator('[data-table-add]')).toHaveCount(0);
  await expect(local.getByText('Add to session report')).toBeVisible();
  const prompts: string[] = [];
  page.on('dialog', async (dialog) => {
    prompts.push(dialog.message());
    await dialog.accept();
  });
  const opener = page.getByRole('button', {
    name: 'Session report',
    exact: true,
  });
  await opener.press('Enter');
  const dialog = page.locator('[data-web-shell-session-report]');
  const title = dialog.getByLabel('Title', { exact: true });
  await title.focus();
  await title.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  await expect(title).toBeFocused();
  await title.fill('New edit');
  await title.dispatchEvent('keydown', { key: 'Escape', keyCode: 229 });
  await expect(title).toBeFocused();
  expect(prompts).toEqual([]);
  await title.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expect(note).toHaveValue('Unsaved panel note');
  expect(prompts).toEqual(['Discard unsaved changes?']);
});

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
  await expect(report.getByText('Add to session report')).toHaveCount(0);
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

test('reviews a saved report before explicit public publication and retains the link when registration fails', async ({
  page,
  baseURL,
}, info) => {
  const { scenario } = await openDaemonTable(page, baseURL!, {
    width: 1440,
    height: 900,
    theme: 'light',
    trusted: true,
    reportPublication: true,
  });
  const revision = 3;
  const publicationId = randomUUID();
  const destination = {
    target: 'oss',
    id: 'https://example.oss-cn-test.aliyuncs.com/reports',
    visibility: 'public-read',
    trustedHost: true,
  };
  const now = new Date().toISOString();
  const blockId = randomUUID();
  const document: ReportDocumentV1 = {
    schemaVersion: 1,
    id: randomUUID(),
    revision,
    title: 'Regional report',
    description: '',
    createdAt: now,
    updatedAt: now,
    blocks: [
      { id: blockId, type: 'text', title: 'Summary', text: 'Berlin leads' },
    ],
  };
  const html = '<!doctype html><p>Berlin leads</p>';
  const confirmations: unknown[] = [];
  const path = `/session/${scenario.sessionId}/report`;
  await page.route('https://example.oss-cn-test.aliyuncs.com/**', (route) =>
    route.abort(),
  );
  await page.route(`**${path}**`, async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;
    if (pathname.endsWith(path)) {
      expect(req.method()).toBe('GET');
      await route.fulfill({ json: { revision, document } });
      return;
    }
    expect(req.method()).toBe('POST');
    if (pathname.endsWith('/prepare')) {
      expect(req.postDataJSON()).toEqual({ expectedRevision: revision });
      await route.fulfill({
        json: {
          publicationId,
          revision,
          expiresAt: Date.now() + 300_000,
          html,
          contentDigest: createHash('sha256').update(html).digest('hex'),
          destination,
          checks: {
            sensitiveHeader: false,
            blocks: [
              {
                blockId,
                sampled: false,
                truncated: false,
                sensitiveText: false,
                sensitiveColumns: [],
              },
            ],
          },
        },
      });
      return;
    }
    if (pathname.endsWith('/preview')) {
      expect(req.postDataJSON()).toEqual({ expectedRevision: revision });
      await route.fulfill({ json: { revision, html } });
      return;
    }
    expect(pathname).toMatch(/\/report\/publish$/);
    confirmations.push(req.postDataJSON());
    await route.fulfill({
      json: {
        publicationId,
        status: 'published',
        registration: 'failed',
        url: `${destination.id}/${publicationId}/index.html`,
      },
    });
  });

  await page
    .getByRole('button', { name: 'Session report', exact: true })
    .click();
  const dialog = page.locator('[data-web-shell-session-report]');
  await expect(dialog.getByLabel('Text 1', { exact: true })).toHaveValue(
    'Berlin leads',
  );
  await dialog.getByRole('button', { name: 'Review publication' }).click();
  await expect(dialog.locator('iframe')).toHaveAttribute('sandbox', '');
  await expect(dialog.locator('iframe')).toHaveAttribute('srcdoc', html);
  const warning = dialog.getByText(/Public: anyone/);
  const publish = dialog.getByRole('button', { name: 'Publish publicly' });
  await expect(warning).toBeVisible();
  await publish.scrollIntoViewIfNeeded();
  await dialog.screenshot({ path: info.outputPath('publication-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await publish.scrollIntoViewIfNeeded();
  await expect(warning).toBeInViewport();
  expect(
    await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await dialog.screenshot({ path: info.outputPath('publication-mobile.png') });
  expect(confirmations).toEqual([]);
  await publish.click();
  await expect(dialog.getByText(/artifact registration failed/)).toBeVisible();
  await dialog.getByText('Preview saved version').click();
  await expect(dialog.locator('iframe')).toHaveAttribute('srcdoc', html);
  await expect(
    dialog.getByText(`${destination.id}/${publicationId}/index.html`, {
      exact: true,
    }),
  ).toBeVisible();
  const copy = dialog.getByRole('button', { name: 'Copy link · v3' });
  await copy.scrollIntoViewIfNeeded();
  await expect(copy).toBeInViewport();
  expect(
    await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await dialog.screenshot({ path: info.outputPath('publication-result.png') });
  expect(confirmations).toEqual([{ publicationId, revision, confirmed: true }]);
});
