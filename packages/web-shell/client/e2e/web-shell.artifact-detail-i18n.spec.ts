import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// Guards the zh coverage sweep (docs/design/web-shell-zh-coverage.md): the
// artifact detail panel must render its copy through the catalog, not
// hardcoded English.
const baseArtifact = {
  id: 'artifact-detail-i18n',
  title: 'Quarterly report',
  kind: 'file',
  storage: 'published',
  source: 'tool',
  status: 'available',
  workspacePath: 'report.md',
  mimeType: 'text/markdown',
  sizeBytes: 2048,
  retention: 'ephemeral',
  clientRetained: false,
  toolCallId: 'make-report',
  toolName: 'Artifact',
  createdAt: '2026-10-22T00:00:00Z',
  updatedAt: '2026-10-22T00:00:00Z',
};

for (const language of ['en', 'zh-CN'] as const) {
  test(`artifact detail panel copy follows the UI language (${language})`, async ({
    page,
    baseURL,
  }, testInfo) => {
    const zh = language === 'zh-CN';
    const scenario = createWebShellDaemonScenario({
      capabilities: { features: ['session_events', 'session_artifacts'] },
      events: [
        userTextEvent('Publish the quarterly report.', { id: 1 }),
        toolCallEvent('make-report', 'Artifact', {}, { id: 2 }),
        assistantTextEvent('Report published.', { id: 3 }),
        turnCompleteEvent('done', { id: 4 }),
      ],
      artifacts: [baseArtifact],
    });
    await page.setViewportSize({ width: 1500, height: 1000 });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL ?? baseURL),
    });
    await page.goto(`/session/${scenario.sessionId}?lang=${language}`);
    await expect(
      page.getByText('Report published.', { exact: true }),
    ).toBeVisible();

    const card = page.locator('[class*="artifactSummary"]');
    await expect(card).toHaveCount(1);
    await card
      .getByRole('button', { name: zh ? '打开' : 'Open', exact: true })
      .click();

    const panel = page.getByRole('complementary', {
      name: zh ? '右侧面板' : 'Right panel',
    });
    await expect(panel).toBeVisible();

    const detail = panel.locator('[class*="detail"]').first();
    await expect(detail).toBeVisible();
    const labels = detail.locator('[class*="fieldLabel"]');
    await expect(labels).toHaveText(
      zh
        ? [
            '类型',
            '存储',
            '状态',
            '来源',
            '大小',
            '创建时间',
            '更新时间',
            '工具',
            '工具调用',
          ]
        : [
            'Type',
            'Storage',
            'Status',
            'Source',
            'Size',
            'Created',
            'Updated',
            'Tool',
            'Tool call',
          ],
    );
    await expect(detail.locator('[class*="sectionTitle"]')).toHaveText(
      zh ? ['产物', '位置'] : ['Artifact', 'Location'],
    );
    const values = detail.locator('[class*="fieldValue"]');
    await expect(values.nth(0)).toHaveText('Markdown');
    await expect(values.nth(1)).toHaveText(zh ? '已发布' : 'published');
    await expect(values.nth(2)).toHaveText(zh ? '可用' : 'available');
    await expect(values.nth(3)).toHaveText(zh ? '工具' : 'tool');
    await expect(detail).toContainText('report.md');

    // Created/updated render as local time, with the raw ISO kept on hover.
    const stamped = detail.locator(
      '[class*="fieldValue"][title="2026-10-22T00:00:00Z"]',
    );
    await expect(stamped).toHaveCount(2);
    for (const el of await stamped.all()) {
      await expect(el).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    }

    const close = page.locator('[class*="tabCloseButton"]');
    await expect(close).toHaveAttribute('title', zh ? '关闭' : 'Close');
    await expect(close).toHaveAttribute(
      'aria-label',
      zh ? '关闭 report.md' : 'Close report.md',
    );
  });
}
