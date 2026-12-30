import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test('matches restored files to prompts across text-only history pages', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'session_artifacts',
        'session_transcript_pagination',
      ],
    },
    events: [
      {
        v: 1,
        id: 4,
        type: 'history_truncated',
        data: { fullTranscriptAvailable: true, recordId: 'latest' },
      },
      userTextEvent('Add a note', { id: 5, promptId: 'note' }),
      assistantTextEvent('Note ready.', { id: 6 }),
      turnCompleteEvent('note', { id: 7 }),
    ],
    transcriptPage: {
      events: [
        userTextEvent('Prepare a report', { id: 1, promptId: 'report' }),
        assistantTextEvent('Report ready.', { id: 2 }),
        turnCompleteEvent('report', { id: 3 }),
      ],
    },
    artifacts: ['note', 'report', 'unrelated'].map((turnId) => ({
      id: turnId,
      turnId,
      title: turnId + '.md',
      kind: 'file',
      storage: 'workspace',
      workspacePath: 'imports/copy/' + turnId + '.md',
      source: 'tool',
      status: 'available',
      retention: 'restorable',
      clientRetained: false,
      createdAt: '2026-10-22T00:00:00Z',
      updatedAt: '2026-10-22T00:00:00Z',
    })),
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const cards = page.locator(
    '[data-web-shell-message-list] [class*="artifactSummary"]',
  );
  await page.route('**/transcript?*', async (route) => {
    await expect(cards).toContainText(['note.md']);
    await route.fallback();
  });
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  await expect(page.getByText('Report ready.')).toBeVisible();
  await expect(cards).toHaveCount(2);
  await expect(cards).toContainText(['report.md', 'note.md']);
  await expect(
    cards.first().getByRole('button', { name: /^(Open|Preview)$/i }),
  ).toBeEnabled();
});

for (const language of ['en', 'zh-CN']) {
  test(`artifact text stays clear of its actions on narrow screens (${language})`, async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario({
      capabilities: { features: ['session_events', 'session_artifacts'] },
      events: [
        userTextEvent('Create Markdown artifacts.', { id: 1 }),
        toolCallEvent('make-artifacts', 'Artifact', {}, { id: 2 }),
        assistantTextEvent('Artifacts ready.', { id: 3 }),
        turnCompleteEvent('done', { id: 4 }),
      ],
      artifacts: [
        'fy27b14-ui-feature-testset.md',
        `${'long-filename-'.repeat(12)}.md`,
        'short.md',
      ].map((name, index) => ({
        id: `artifact-${index}`,
        title: name,
        kind: 'file',
        storage: 'workspace',
        source: 'tool',
        status: index === 2 ? 'available' : 'changed',
        workspacePath: name,
        mimeType: 'text/markdown',
        description: 'Quarterly report with regional breakdown and forecasts',
        sizeBytes: 12083,
        retention: 'ephemeral',
        clientRetained: false,
        toolCallId: 'make-artifacts',
        toolName: 'Artifact',
        createdAt: '2026-10-22T00:00:00Z',
        updatedAt: '2026-10-22T00:00:00Z',
      })),
    });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.goto(`/session/${scenario.sessionId}?lang=${language}`);
    const infos = page.locator(
      '[data-web-shell-message-list] [class*="artifactInfo"]',
    );
    await expect(infos).toHaveCount(3);

    for (const width of [320, 375, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const info of await infos.all()) {
        const summary = info.locator('..');
        const actions = summary.locator('[class*="actions"]');
        await expect(info).toContainText('Quarterly report');
        await expect(actions.getByRole('button')).toHaveCount(4);
        await expect(
          actions.getByRole('button', {
            name: language === 'en' ? 'Continue editing' : '继续修改',
          }),
        ).toBeVisible();
        await expect(
          actions.getByRole('button', {
            name: language === 'en' ? 'Copy path' : '复制路径',
          }),
        ).toBeVisible();
        await expect(actions).toBeVisible();
        // The sidebar animates during resize. Compare all edges in one frame.
        const layout = await info.evaluate((element) => {
          const card = element.parentElement!;
          const buttons = card
            .querySelector('[class*="actions"]')!
            .getBoundingClientRect();
          return {
            cardRight: card.getBoundingClientRect().right,
            buttonsRight: buttons.right,
            lines: Array.from(
              element.querySelectorAll(':scope > div'),
              (line) => {
                const { width, right, bottom } = line.getBoundingClientRect();
                return {
                  width,
                  clear: right <= buttons.left || bottom <= buttons.top,
                };
              },
            ),
          };
        });
        expect(layout.buttonsRight).toBeLessThanOrEqual(layout.cardRight);
        expect(layout.lines.length).toBeGreaterThan(0);
        for (const line of layout.lines) {
          expect(line.width).toBeGreaterThan(0);
          expect(line.clear).toBe(true);
        }
        for (const text of await info.locator(':scope > div').all()) {
          await expect(text).toHaveCSS('overflow-x', 'hidden');
          await expect(text).toHaveCSS('text-overflow', 'ellipsis');
        }
      }
    }

    const info = infos.first();
    const summary = info.locator('..');
    const card = summary.locator('..');
    const actions = summary.locator('[class*="actions"]');
    await actions.evaluate((element) => {
      for (const label of ['Share artifact', 'Publish to workspace']) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.style.whiteSpace = 'nowrap';
        element.append(button);
      }
    });
    for (const width of [420, 425, 475, 505, 550]) {
      await card.evaluate((element, width) => {
        element.style.width = `${width}px`;
      }, width);
      const infoBounds = (await info.boundingBox())!;
      const actionBounds = (await actions.boundingBox())!;
      const summaryBounds = (await summary.boundingBox())!;
      expect(infoBounds.width).toBeGreaterThan(100);
      if (width > 500) {
        expect(infoBounds.x + infoBounds.width).toBeLessThanOrEqual(
          actionBounds.x,
        );
      } else {
        expect(infoBounds.y + infoBounds.height).toBeLessThanOrEqual(
          actionBounds.y,
        );
      }
      expect(actionBounds.x + actionBounds.width).toBeLessThanOrEqual(
        summaryBounds.x + summaryBounds.width,
      );
    }
  });
}
