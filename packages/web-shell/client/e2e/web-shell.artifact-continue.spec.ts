/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'desktop', () => {
    test.use({
      hasTouch: touch,
      isMobile: touch,
      viewport: { width: touch ? 375 : 1500, height: 850 },
      colorScheme: touch ? 'dark' : 'light',
    });
    test('continue editing from a card and saved preview without sending @smoke', async ({
      page,
    }, testInfo) => {
      const common = {
        source: 'tool',
        status: 'available',
        retention: 'restorable',
        clientRetained: false,
        toolCallId: 'publish',
        toolName: 'artifact',
        createdAt: '2026-10-22T00:00:00Z',
        updatedAt: '2026-10-22T00:00:00Z',
      } as const;
      const scenario = createWebShellDaemonScenario({
        capabilities: { features: ['session_events', 'session_artifacts'] },
        events: [
          userTextEvent('Create a report', { id: 1 }),
          toolCallEvent('publish', 'Artifact', {}, { id: 2 }),
          assistantTextEvent('Report ready.', { id: 3 }),
          turnCompleteEvent('done', { id: 4 }),
        ],
        artifacts: [
          {
            ...common,
            id: 'notes',
            title: 'notes.md',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'my notes.md',
          },
          {
            ...common,
            id: 'source',
            title: 'page.html',
            kind: 'html',
            storage: 'workspace',
            workspacePath: 'src/page.html',
            status: 'changed',
          },
          {
            ...common,
            id: 'saved',
            title: 'Report',
            kind: 'html',
            storage: 'published',
            url: 'file:///snapshots/index.html',
            metadata: {
              artifactType: 'web_preview_snapshot',
              publishedUrl: 'file:///saved/index.html',
              'qwen.published.sourceWorkspacePath': 'src/page.html',
              'qwen.published.sourceArtifactId': 'source',
              'qwen.published.sourceRevision': 1,
              'qwen.published.sourceSha256': 'a'.repeat(64),
            },
          },
        ],
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      await page.route('**/artifacts/saved/content', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<h1>Saved report</h1>',
        }),
      );
      await page.goto(`/session/${scenario.sessionId}?lang=en`);
      const chat = page.locator('[data-web-shell-message-list]');
      const notesCard = chat
        .locator('[class*="artifactSummary"]')
        .filter({ hasText: 'notes.md' });
      const copied = await page.evaluate(() => {
        const values: string[] = [];
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text: string) => {
              values.push(text);
            },
          },
        });
        (window as unknown as { __copiedPaths?: string[] }).__copiedPaths =
          values;
        return true;
      });
      expect(copied).toBe(true);
      await notesCard
        .getByRole('button', { name: /^Copy path: my notes\.md$/ })
        .click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __copiedPaths?: string[] })
                .__copiedPaths ?? [],
          ),
        )
        .toEqual(['my notes.md']);
      const edit = chat.getByRole('button', { name: 'Continue editing' });
      await expect(edit).toBeVisible();
      const editor = page
        .locator(
          touch
            ? 'textarea[data-web-shell-composer-editor]'
            : '.cm-content[contenteditable=true]',
        )
        .first();
      await editor.fill('Keep this draft');
      const tags = page.locator('[data-web-shell-composer-tag]');
      await edit.press('Enter');
      await expect(tags).toHaveCount(1);
      await expect(tags).toContainText(['my notes.md']);
      await edit.click();
      await expect(tags).toHaveCount(1);
      await expect(tags).toContainText(['my notes.md']);
      const snapshot = chat
        .locator('[class*="artifactSummary"]')
        .filter({ hasText: 'page.html' });
      await snapshot.getByRole('button', { name: 'Preview' }).click();
      const preview = page.locator('[data-web-shell-saved-preview]');
      await expect(preview).toBeVisible();
      const action = page
        .getByRole('tablist', { name: 'Right panel' })
        .locator('..')
        .getByRole('button', { name: 'Edit current source' });
      await expect(action).toHaveAttribute('title', /src\/page.html/);
      await expect(action).toBeInViewport({ ratio: 1 });
      await page.screenshot({
        path: testInfo.outputPath('preview.png'),
        animations: 'disabled',
      });
      if (!touch) {
        await page
          .getByRole('button', { name: 'Fullscreen', exact: true })
          .click();
        await expect(
          page.getByRole('button', { name: 'Exit fullscreen' }),
        ).toBeVisible();
      }
      await action.click();
      await expect(tags).toContainText(['my notes.md', 'src/page.html']);
      if (touch) {
        await expect(preview).toBeHidden();
        await expect(editor).toBeFocused();
      } else {
        await expect(preview).toBeVisible();
        await expect(editor).toBeFocused();
      }
      await page.screenshot({ path: testInfo.outputPath('draft.png') });
      await tags
        .first()
        .getByRole('button', { name: /Remove/ })
        .click();
      await expect(tags).toHaveCount(1);
      await expect(tags).toContainText(['src/page.html']);
      if (touch) await expect(editor).toHaveValue('Keep this draft');
      else await expect(editor).toHaveText('Keep this draft');

      await page.route(/\/stat\?path=src%2Fpage\.html/, (route) =>
        touch
          ? route.fulfill({ status: 403, json: { error: 'Access denied' } })
          : route.fulfill({ json: { type: 'file', sizeBytes: 24 } }),
      );
      await page.route(/\/file\/bytes\?path=src%2Fpage\.html/, (route) =>
        route.fulfill({ status: 404, json: { error: 'No such file' } }),
      );
      await snapshot
        .getByRole('button', { name: 'Download current source' })
        .click();
      await expect(snapshot).toContainText('Source file unavailable');
      await expect(snapshot.getByText('Edit current source')).toHaveCount(0);
      await expect(edit).toBeVisible();
      if (touch) {
        await snapshot.getByRole('button', { name: 'Preview' }).click();
      }
      await expect(preview).toBeVisible();
      await expect(action).toHaveCount(0);
      expect(daemon.promptRequests()).toHaveLength(0);
    });
  });
}
