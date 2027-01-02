/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  userTextEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

test('@smoke opens a session publication only after explicit selection', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const url = 'https://preview.example.test/app/';
  const artifact = {
    id: 'site',
    kind: 'html',
    storage: 'published',
    source: 'tool',
    status: 'available',
    title: 'private-title',
    url,
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-09-07T00:00:00.000Z',
    updatedAt: '2026-09-07T00:00:00.000Z',
    toolName: 'Artifact',
  } as const;
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: ['session_events', 'session_artifacts', 'session_tasks'],
    },
    workflowTasks: [
      {
        kind: 'monitor',
        id: 'dev',
        label: 'Dev',
        description: 'Dev',
        status: 'running',
        startTime: 1,
        runtimeMs: 1000,
        command: 'npm run dev',
        eventCount: 1,
        lastEventTime: 2,
        droppedLines: 0,
        recentEvents: [{ at: 2, line: ' ┃ Local http://localhost:5173/' }],
      },
    ],
    events: [
      userTextEvent('Build a page.', { id: 1 }),
      turnCompleteEvent('build', { id: 2 }),
    ],
    artifacts: [
      {
        ...artifact,
        id: 'first',
        url: 'https://preview.example.test/private-first/',
      },
      artifact,
      {
        ...artifact,
        id: 'signed',
        url: 'https://private-site.example.test/?token=private-key',
      },
    ],
  });
  scenario.sessions[0]!.hasRunningBackgroundTasks = true;
  await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const requests: string[] = [];
  await page.route(
    /^https?:\/\/(?:(?:preview|private-site)\.example\.test|localhost:5173)\//,
    async (route) => {
      requests.push(route.request().url());
      await route.fulfill({
        contentType: 'text/html',
        body: 'Selected preview',
      });
    },
  );
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await page
    .getByRole('button', { name: 'Toggle right panel', exact: true })
    .click();
  await page.getByTestId('right-panel-open-web-preview').click();
  const panel = page.locator('[data-web-shell-web-preview]:visible');
  await expect(
    panel.getByRole('textbox', { name: 'Development URL' }),
  ).toHaveValue('');
  const candidate = panel.getByRole('button', {
    name: /preview\.example\.test.*Published #2/,
  });
  await expect(
    panel.getByRole('button', { name: /Published #1/ }),
  ).toBeVisible();
  await expect(candidate).toBeVisible();
  await expect(
    panel.getByRole('button', { name: /localhost:5173/ }),
  ).toBeVisible();
  await expect(panel).toContainText('not a remote workspace');
  await expect(panel).not.toContainText('private-');
  await expect(panel.locator('iframe')).toHaveCount(0);
  await panel.screenshot({ path: info.outputPath('desktop.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(candidate).toBeInViewport();
  await panel.screenshot({ path: info.outputPath('narrow.png') });
  expect(requests).toEqual([]);
  await candidate.click();
  await expect(
    panel
      .frameLocator('iframe')
      .frameLocator('iframe')
      .getByText('Selected preview'),
  ).toBeVisible();
  expect(requests).toEqual([url]);
});

test('preserves reverse-opened preview inputs while saved previews restore', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const urlA = 'https://preview.example.test/a/';
  const urlB = 'https://preview.example.test/b/';
  const makeArtifact = (
    id: string,
    title: string,
    url: string,
    toolCallId: string,
  ) => ({
    id,
    turnId: 'build-pages',
    kind: 'html' as const,
    storage: 'published' as const,
    source: 'tool' as const,
    status: 'available' as const,
    title,
    url,
    retention: 'restorable' as const,
    clientRetained: false,
    createdAt: '2026-09-07T00:00:00.000Z',
    updatedAt: '2026-09-07T00:00:00.000Z',
    toolCallId,
    toolName: 'Artifact',
  });
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: ['session_events', 'session_artifacts', 'session_tasks'],
    },
    workflowTasks: [
      {
        kind: 'monitor',
        id: 'dev',
        label: 'Dev',
        description: 'Dev',
        status: 'running',
        startTime: 1,
        runtimeMs: 1000,
        command: 'npm run dev',
        eventCount: 1,
        lastEventTime: 2,
        droppedLines: 0,
        recentEvents: [{ at: 2, line: 'Local: http://localhost:5173/' }],
      },
    ],
    events: [
      userTextEvent('Build pages.', { id: 1, promptId: 'build-pages' }),
      toolCallEvent(
        'record-b',
        'Artifact',
        { title: 'Page B', url: urlB },
        { id: 2, rawOutput: { recorded: true } },
      ),
      toolCallEvent(
        'record-a',
        'Artifact',
        { title: 'Page A', url: urlA },
        { id: 3, rawOutput: { recorded: true } },
      ),
      turnCompleteEvent('build-pages', { id: 4 }),
    ],
    artifacts: [
      makeArtifact('b', 'Page B', urlB, 'record-b'),
      makeArtifact('a', 'Page A', urlA, 'record-a'),
    ],
  });
  scenario.sessions[0]!.hasRunningBackgroundTasks = true;
  await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const loads = { a: 0, b: 0 };
  await page.route(
    /^https:\/\/preview\.example\.test\/(a|b)\/$/,
    async (route) => {
      const key = route.request().url().includes('/b/') ? 'b' : 'a';
      loads[key]++;
      await route.fulfill({
        contentType: 'text/html',
        body: `<input aria-label="Page ${key.toUpperCase()} input">`,
      });
    },
  );
  let holdTasks = false;
  let releaseTasks: (() => void) | undefined;
  let notifyTasks: (() => void) | undefined;
  let tasksGate = Promise.resolve();
  let tasksSeen = Promise.resolve();
  await page.route(/\/session\/[^/]+\/tasks(?:\?|$)/, async (route) => {
    if (holdTasks) {
      notifyTasks?.();
      await tasksGate;
    }
    await route.fallback();
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await expect(
    page
      .locator('[data-web-shell-message-list]')
      .getByText('Page B', { exact: true }),
  ).toBeVisible();
  const liveSource = JSON.stringify([
    null,
    scenario.workspaceCwd,
    scenario.sessionId,
  ]);
  const stateKey = `${scenario.workspaceCwd}\0${scenario.sessionId}`;
  await page.evaluate(
    ({ stateKey, liveSource, urlA, urlB }) => {
      const storageKey = 'qwen-code-web-shell-right-panel-state';
      const states = JSON.parse(
        window.localStorage.getItem(storageKey) ?? '{}',
      ) as Record<string, unknown>;
      states[stateKey] = {
        open: true,
        activeTabId: 'web-preview:b',
        tabs: [
          { id: 'monitor:m', kind: 'monitor', title: 'Dev', taskId: 'm' },
          {
            id: 'web-preview:a',
            kind: 'web_preview',
            title: 'Page A',
            url: urlA,
            viewport: 'desktop',
            liveSource,
          },
          {
            id: 'web-preview:b',
            kind: 'web_preview',
            title: 'Page B',
            url: urlB,
            viewport: 'desktop',
            liveSource,
          },
        ],
      };
      window.localStorage.setItem(storageKey, JSON.stringify(states));
    },
    { stateKey, liveSource, urlA, urlB },
  );
  holdTasks = true;
  tasksGate = new Promise((resolve) => {
    releaseTasks = resolve;
  });
  tasksSeen = new Promise((resolve) => {
    notifyTasks = resolve;
  });
  await page.reload();
  await tasksSeen;
  const transcript = page.locator('[data-web-shell-message-list]');
  await expect(transcript.getByText('Page B', { exact: true })).toBeVisible();
  await transcript.locator('[title="Page B"] > button').click();
  const active = page.locator('[data-web-shell-web-preview]:visible');
  const inputB = active
    .frameLocator('iframe')
    .frameLocator('iframe')
    .getByRole('textbox');
  await expect(inputB).toBeVisible();
  await inputB.fill('keep B');
  await transcript.locator('[title="Page A"] > button').click();
  const inputA = active
    .frameLocator('iframe')
    .frameLocator('iframe')
    .getByRole('textbox');
  await expect(inputA).toBeVisible();
  await inputA.fill('keep A');
  expect(loads).toEqual({ a: 1, b: 1 });
  const tasksResponse = page.waitForResponse((response) =>
    /\/session\/[^/]+\/tasks(?:\?|$)/.test(response.url()),
  );
  releaseTasks?.();
  await tasksResponse;
  await expect
    .poll(() =>
      page.evaluate(
        ({ stateKey }) => {
          const storageKey = 'qwen-code-web-shell-right-panel-state';
          const states = JSON.parse(
            window.localStorage.getItem(storageKey) ?? '{}',
          ) as Record<string, { activeTabId?: string | null }>;
          return states[stateKey]?.activeTabId;
        },
        { stateKey },
      ),
    )
    .toBe('web-preview:a');
  await page.getByRole('tab', { name: 'Page B', exact: true }).click();
  await expect(inputB).toHaveValue('keep B');
  await page.getByRole('tab', { name: 'Page A', exact: true }).click();
  await expect(inputA).toHaveValue('keep A');
  expect(loads).toEqual({ a: 1, b: 1 });
});
