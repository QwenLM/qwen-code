/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('Event Inbox confirms filtered cleanup and retries only failed sessions @smoke', async ({
  page,
}, testInfo) => {
  const workspaceCwd = '/tmp/inbox-batch';
  const sessions = [
    'chat',
    'match-one',
    'match-two',
    'match-busy',
    'hidden',
  ].map((sessionId, i) => ({
    sessionId,
    workspaceCwd,
    displayName: sessionId,
    clientCount: 1,
    hasActivePrompt: sessionId === 'match-busy',
    updatedAt: '2026-12-14T10:00:00.000Z',
    prs: i
      ? [
          {
            number: i,
            url: `https://github.com/example/project/pull/${i}`,
            state: 'merged' as const,
          },
        ]
      : [],
  }));
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'chat',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const calls: unknown[] = [];
  await page.route('**/sessions/archive', async (route) => {
    calls.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        archived: calls.length === 1 ? ['match-one'] : ['match-two'],
        alreadyArchived: [],
        notFound: [],
        errors:
          calls.length === 1
            ? [{ sessionId: 'match-two', error: 'try again' }]
            : [],
      },
    });
  });
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.goto('/');
  const nav = page.getByRole('button', { name: /^Event Inbox/ });
  if (!(await nav.isVisible()))
    await page.getByRole('button', { name: 'More', exact: true }).click();
  await nav.click();
  const byId = (key: string) => page.getByTestId(`event-inbox-${key}`);
  await expect(byId('card')).toHaveCount(4);
  await byId('search').fill('match');
  await expect(byId('card')).toHaveCount(3);
  await expect(byId('batch')).toBeVisible({ timeout: 4000 });
  await byId('batch').click();
  await expect(byId('merged')).toContainText('Archive merged sessions in view');
  await byId('merged').click();
  await expect(page.getByRole('alertdialog')).toContainText('match-one');
  await expect(page.getByRole('alertdialog')).not.toContainText('match-busy');
  await expect(byId('merged')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(calls).toEqual([]);
  await byId('batch').click();
  await byId('merged').click();
  await byId('confirm').click();
  await byId('retry').click();
  await byId('confirm').click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect.poll(() => calls.length).toBe(2);
  expect(calls).toEqual([
    {
      sessionIds: expect.arrayContaining(['match-one', 'match-two']),
      requireIdle: true,
    },
    { sessionIds: ['match-two'], requireIdle: true },
  ]);
  expect(calls[0]).toHaveProperty('sessionIds.length', 2);
  await byId('batch').click();
  await byId('select').click();
  await expect(byId('select')).toHaveCount(0);
  await expect(byId('ack-visible')).toHaveCount(0);
  const card = (name: string) => byId('card').filter({ hasText: name });
  const controls: string[] = [];
  for (const url of ['**/session/match-busy/cancel', '**/session/match-one']) {
    await page.route(url, async (route) => {
      const request = route.request();
      controls.push(`${request.method()} ${new URL(request.url()).pathname}`);
      await route.fulfill({ status: 204 });
    });
  }
  for (const [name, action] of [
    ['match-busy', 'cancel'],
    ['match-one', 'release'],
  ] as const) {
    await card(name).getByTestId('event-inbox-check').click();
    await byId('batch').click();
    await byId(action).click();
    await expect(page.getByRole('alertdialog')).toContainText(name);
    await byId('confirm').click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
  }
  expect(controls).toEqual([
    'POST /session/match-busy/cancel',
    'DELETE /session/match-one',
  ]);
  await card('match-busy').getByTestId('event-inbox-check').click();
  await byId('batch').click();
  await expect(byId('selected-ack')).toContainText('Mark selected events done');
  await byId('selected-ack').click();
  await expect(byId('card')).toHaveCount(2);
  const deletes: unknown[] = [];
  await page.route('**/sessions/delete', async (route) => {
    deletes.push(route.request().postDataJSON());
    await route.fulfill({
      json: { removed: ['match-two'], notFound: [], errors: [] },
    });
  });
  await card('match-two').click();
  await byId('side-more').click();
  await byId('delete').click();
  await expect(page.getByRole('alertdialog')).toContainText('cannot be undone');
  expect(deletes).toEqual([]);
  await byId('confirm').click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(deletes).toEqual([{ sessionIds: ['match-two'], requireIdle: true }]);
});

test('merged review cleanup never includes an author via a visible error @smoke', async ({
  page,
}, testInfo) => {
  const workspaceCwd = '/tmp/inbox-roles';
  const sessions = (['fix', 'review', 'verify'] as const).map((role, i) => ({
    workspaceCwd,
    sessionId: role,
    displayName: `worker-${role}`,
    hasTurnError: role === 'fix',
    hasActivePrompt: false,
    clientCount: 1,
    updatedAt: '2026-12-14T10:00:00.000Z',
    prs: [
      {
        role,
        number: i + 1,
        url: `https://github.com/example/project/pull/${i + 1}`,
        state: 'merged' as const,
      },
    ],
  }));
  await installMockDaemon(
    page,
    createWebShellDaemonScenario({
      workspaceCwd,
      sessionId: 'chat',
      sessions,
      capabilities: {
        features: [
          'session_events',
          'session_source_metadata',
          'workspace_session_live_state',
          'workspace_session_metadata',
          'session_archive',
          'session_archive_idle_guard',
        ],
      },
    }),
    { baseURL: String(testInfo.project.use.baseURL) },
  );
  const calls: unknown[] = [];
  await page.route('**/sessions/archive', async (route) => {
    calls.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        archived: ['review', 'verify'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/event-inbox');
  const byId = (key: string) => page.getByTestId(`event-inbox-${key}`);
  await expect(byId('card')).toHaveCount(1);
  await expect(byId('merged-group')).toContainText('3');
  await byId('merged-group-toggle').click();
  await expect(byId('card')).toHaveCount(4);
  await byId('binding').selectOption('merged');
  await expect(byId('card')).toHaveCount(3);
  await byId('batch').click();
  await byId('merged').click();
  await expect(page.getByRole('alertdialog')).not.toContainText('worker-fix');
  await byId('confirm').click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(calls).toEqual([
    {
      sessionIds: expect.arrayContaining(['review', 'verify']),
      requireIdle: true,
    },
  ]);
  expect(calls[0]).toHaveProperty('sessionIds.length', 2);
  await byId('batch').click();
  await byId('select').click();
  await expect(byId('select')).toHaveCount(0);
  await expect(byId('check')).toHaveCount(2);
  await byId('check').first().click();
  await byId('batch').click();
  await byId('selected-ack').click();
  await expect(byId('card')).toHaveCount(2);
  await byId('undo').click();
  await expect(byId('card')).toHaveCount(3);
});
