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

test('Inbox reviews watches and settles only confirmed restart targets @smoke', async ({
  page,
}, testInfo) => {
  const cwd = '/tmp/inbox-recovery';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'restart_recovery',
        'restart_recovery_dismiss',
        'autofix_pr_watches',
      ],
      workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const now = new Date().toISOString();
  const sessions = [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  ].map((sessionId) => ({ sessionId, workspace: cwd }));
  const writes: unknown[] = [];
  await page.route('**/sessions/recovery', (route) =>
    route.fulfill({
      json: {
        workspaces: [
          {
            v: 1,
            workspace: cwd,
            cwd,
            workspaceId: 'primary',
            truncated: false,
            items: sessions.map(({ sessionId }) => ({
              sessionId,
              lastActivityAt: now,
              interruption: 'in_flight',
            })),
          },
        ],
      },
    }),
  );
  await page.route('**/sessions/recovery/*', (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        results: route.request().url().endsWith('/continue')
          ? [
              { ...sessions[0], status: 'accepted' },
              { ...sessions[1], status: 'failed', code: 'busy' },
            ]
          : [{ ...sessions[1], status: 'dismissed' }],
      },
    });
  });
  await page.route('**/autofix-pr/watches*', (route) =>
    route.fulfill({
      json: {
        v: 1,
        available: true,
        root: cwd,
        now,
        watches: [
          {
            repo: 'acme/widgets',
            host: 'github.com',
            url: 'https://github.com/acme/widgets/pull/12',
            pr: 12,
            session: scenario.sessionId,
            headSha: 'a'.repeat(40),
            headRefName: 'feat',
            pushes: 1,
            maxPushes: 10,
            preparedAt: now,
            lastCheck: now,
            lastRound: null,
            checkedRecently: true,
            watch: { every: 2, reply: true, instructions: '' },
            ended: null,
            stopped: null,
            fix: null,
            worktreeExists: true,
            needsHuman: [
              { at: now, sha: 'a'.repeat(40), text: 'Choose a cache key' },
            ],
          },
        ],
      },
    }),
  );
  await page.goto('/');
  await expect(page.getByTestId('restart-recovery-panel')).toBeVisible();
  const nav = page.getByRole('button', { name: 'Event Inbox', exact: true });
  if (!(await nav.isVisible()))
    await page.getByRole('button', { name: 'More', exact: true }).click();
  await nav.click();
  const inbox = page.getByTestId('event-inbox-list');
  await expect(inbox).toBeVisible();
  const recovery = inbox.getByTestId('restart-recovery-panel');
  await recovery.getByRole('button', { name: 'Review' }).click();
  await expect(inbox.getByTestId('event-inbox-empty')).not.toBeVisible();
  await inbox.getByText(/acme\/widgets#12/).click();
  await expect(inbox.getByText('Choose a cache key')).toBeVisible();
  page.once('dialog', (dialog) => dialog.dismiss());
  await recovery.getByText('Continue all').click();
  expect(writes).toEqual([]);
  page.on('dialog', (dialog) => dialog.accept());
  await recovery.getByText('Continue all').click();
  await expect(recovery).toContainText('Could not continue (busy)');
  await recovery.getByTestId('restart-recovery-row-dismiss').click();
  await expect(recovery).toHaveCount(0);
  expect(writes).toEqual([{ sessions }, { sessions: [sessions[1]] }]);
});
