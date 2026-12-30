/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const first = '<h1>Current</h1>';
const path = 'report.html';
const common = {
  source: 'tool',
  status: 'available',
  retention: 'restorable',
  clientRetained: false,
  toolCallId: 'publish',
  toolName: 'artifact',
  kind: 'html',
  createdAt: '2026-10-22T00:00:00Z',
  updatedAt: '2026-10-22T00:00:00Z',
} as const;
const file = {
  ...common,
  id: 'source',
  title: path,
  storage: 'workspace',
  workspacePath: path,
} as const;

function reportScenario() {
  return createWebShellDaemonScenario({
    sessionId: 'session-left',
    capabilities: { features: ['session_events', 'session_artifacts'] },
    events: [
      userTextEvent('Prepare report', { id: 1 }),
      toolCallEvent('publish', 'Artifact', {}, { id: 2 }),
      assistantTextEvent('Report ready.', { id: 3 }),
      turnCompleteEvent('done', { id: 4 }),
    ],
    artifacts: [
      file,
      {
        ...common,
        id: 'saved',
        title: 'Report',
        storage: 'published',
        url: 'file:///snapshots/index.html',
        metadata: {
          artifactType: 'web_preview_snapshot',
          publishedUrl: 'file:///saved/index.html',
          'qwen.published.sourceWorkspacePath': path,
          'qwen.published.sourceArtifactId': file.id,
          'qwen.published.sourceRevision': 1,
          'qwen.published.sourceSha256': createHash('sha256')
            .update(first)
            .digest('hex'),
        },
      },
    ],
  });
}

test.use({ viewport: { width: 1920, height: 1080 } });

test('an open preview follows missing source updates in its split pane', async ({
  page,
  baseURL,
}) => {
  const scenario = reportScenario();
  const right = 'session-right';
  scenario.sessions.push({
    ...scenario.sessions[0]!,
    sessionId: right,
    displayName: 'Right report',
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.route('**/session/session-left/artifacts*', (route) =>
    route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        artifacts: [],
        generatedAt: common.createdAt,
        limits: { maxArtifacts: 100 },
      },
    }),
  );
  await page.route('**/artifacts/saved/content*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<h1>Saved snapshot</h1>',
    }),
  );
  await page.goto('/?split=session-left,session-right&lang=en');
  for (const sessionId of [scenario.sessionId, right]) {
    await daemon.sse.waitForConnection(sessionId);
    await daemon.sendEvent(replayCompleteEvent({ sessionId }));
  }
  const chat = page.locator('[data-pane-session-id="session-right"]');
  await chat.getByRole('button', { name: 'Preview', exact: true }).click();
  const panel = page.locator('[data-web-shell-saved-preview]');
  const strip = panel.locator('[data-source-state]');
  await expect(strip).toHaveAttribute('data-source-state', 'current');
  const missing = {
    ...file,
    status: 'missing',
    updatedAt: '2026-10-22T00:01:00Z',
  } as const;
  scenario.artifacts[0] = missing;
  await daemon.sendEvent({
    v: 1,
    id: 5,
    type: 'artifact_changed',
    data: {
      sessionId: right,
      change: { action: 'updated', artifactId: file.id, artifact: missing },
    },
  });
  await expect(chat.getByText('Source file missing')).toBeVisible();
  await expect(strip).toHaveAttribute('data-source-state', 'missing');
  await expect(strip.getByRole('button')).toHaveCount(0);
  await expect(
    panel.frameLocator('iframe').frameLocator('iframe').locator('h1'),
  ).toHaveText('Saved snapshot');
});

test('refresh reads the source and observations update the card, preview and edit actions', async ({
  page,
  baseURL,
}) => {
  const scenario = reportScenario();
  await installMockDaemon(page, scenario, { baseURL });
  const snapshot = '<h1>Saved snapshot</h1>';
  await page.route('**/artifacts/saved/content*', (route) =>
    route.fulfill({ contentType: 'text/html', body: snapshot }),
  );
  let html = first;
  await page.route('**/stat?*', (route) => {
    if (new URL(route.request().url()).searchParams.get('path') !== path)
      return route.fallback();
    if (!html)
      return route.fulfill({
        status: 404,
        json: { error: 'source file deleted' },
      });
    return route.fulfill({
      json: {
        kind: 'stat',
        path,
        type: 'file',
        sizeBytes: html.length,
        modifiedMs: 1,
      },
    });
  });
  await page.route('**/file/bytes?*', (route) =>
    route.fulfill({
      json: {
        kind: 'file_bytes',
        path,
        contentBase64: Buffer.from(html).toString('base64'),
        offset: 0,
        returnedBytes: html.length,
        sizeBytes: html.length,
      },
    }),
  );
  await page.goto('/session/session-left?lang=en');
  const card = page
    .locator('[data-web-shell-message-list]')
    .locator('[class*="artifactSummary"]')
    .filter({ hasText: path });
  await card.getByRole('button', { name: 'Preview' }).click();
  const panel = page.locator('[data-web-shell-saved-preview]');
  const strip = panel.locator('[data-source-state]');
  const heading = panel
    .frameLocator('iframe')
    .frameLocator('iframe')
    .locator('h1');
  await expect(heading).toHaveText('Saved snapshot');
  await strip.getByRole('button', { name: 'View current source' }).click();
  await expect(heading).toHaveText('Current');
  const downloads: string[] = [];
  page.on('download', (download) =>
    downloads.push(download.suggestedFilename()),
  );
  html = '<h1>Updated</h1>';
  const download = strip.getByRole('button', {
    name: 'Download current source',
  });
  await download.click();
  await expect(strip).toHaveAttribute('data-source-state', 'changed');
  await expect(card).toContainText('Source modified since published');
  await expect(heading).toHaveText('Updated');
  expect(downloads).toEqual([]);
  html = '<h1>Newest!</h1>';
  await panel.getByRole('button', { name: 'Refresh preview' }).click();
  await expect(heading).toHaveText('Newest!');
  const sourceDownload = page.waitForEvent('download');
  await download.click();
  expect(await readFile(await (await sourceDownload).path(), 'utf8')).toBe(
    html,
  );
  await expect(
    page.getByRole('button', { name: 'Edit current source' }),
  ).toHaveCount(2);
  html = '';
  await download.click();
  await expect(strip).toHaveAttribute('data-source-state', 'unavailable');
  await expect(heading).toHaveText('Saved snapshot');
  await expect(card).toContainText('Source file unavailable');
  await expect(card.getByRole('button', { name: /Download/ })).toBeDisabled();
  await expect(
    page.getByRole('button', { name: 'Edit current source' }),
  ).toHaveCount(0);
  const savedDownload = page.waitForEvent('download');
  await panel.getByRole('button', { name: /Download/ }).click();
  expect(await readFile(await (await savedDownload).path(), 'utf8')).toBe(
    snapshot,
  );
});
