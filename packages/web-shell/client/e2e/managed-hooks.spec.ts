import { expect, test, type Page } from '@playwright/test';
import type { JavaAgentSession } from '../components/managed/java-managed-agent-client';

const sessionId = 'b8c3e298-2f0d-4663-9380-9b39cb347dcc';
const session: JavaAgentSession = {
  sessionId,
  agentId: 'agent-a',
  title: 'Code review',
  status: 'closed',
  createdAt: 1,
  updatedAt: 1,
  lastSequence: 0,
  capabilities: {
    tasks: false,
    artifacts: false,
    actions: false,
    workspaceTurns: false,
  },
};
const hookCatalog = {
  object: 'agent.hook_catalog',
  session_id: sessionId,
  catalogs: [
    {
      catalog_id: 'review',
      catalog_revision: 1,
      hooks: [
        {
          hook_id: 'review-shell',
          event_name: 'BeforeTool',
          type: 'prompt',
          matcher: 'shell',
          sequential: true,
          async: false,
          fail_closed: false,
          once: false,
        },
      ],
    },
  ],
};

async function registerManagedRoutes(page: Page) {
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/sessions/get')) return route.fulfill({ json: session });
    if (path.endsWith('/sessions/query')) {
      return route.fulfill({ json: { data: [session], hasMore: false } });
    }
    if (
      path.endsWith('/workspaces/query') ||
      path.endsWith('/runtime-nodes/query')
    ) {
      return route.fulfill({ json: { data: [], hasMore: false } });
    }
    if (path.endsWith('/transcript/query')) {
      return route.fulfill({
        json: { items: [], events: [], lastSequence: 0, hasMore: false },
      });
    }
    if (path.endsWith('/user-messages/query')) {
      return route.fulfill({ json: { paused: false, messages: [] } });
    }
    if (path.endsWith('/events/stream')) {
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
}

async function openHooks(page: Page) {
  await page.goto(`/e2e/fixtures/managed-usability.html?session=${sessionId}`);
  await page
    .getByRole('button', { name: 'Session actions: Code review' })
    .first()
    .click();
  const item = page.getByRole('menuitem', { name: 'Hooks', exact: true });
  await expect(item).toBeVisible();
  return item;
}

test('reads and renders the public session Hooks catalog on demand @smoke', async ({
  page,
}, testInfo) => {
  await registerManagedRoutes(page);
  let queries = 0;
  await page.route(
    `**/v1/agents/sessions/${sessionId}/hook-catalog`,
    async (route) => {
      queries++;
      expect(route.request().method()).toBe('GET');
      expect(route.request().postData()).toBeNull();
      expect(route.request().headers()['x-qwen-tenant-id']).toBe(
        'managed-ui-test',
      );
      return route.fulfill({ json: hookCatalog });
    },
  );
  const item = await openHooks(page);
  expect(queries).toBe(0);
  await item.click();
  const dialog = page.getByRole('dialog', { name: 'Hooks · Code review' });
  await expect(dialog.getByText('review-shell')).toBeVisible();
  await expect(dialog.getByText('BeforeTool · prompt')).toBeVisible();
  await expect(dialog.getByText('shell', { exact: true })).toBeVisible();
  expect(queries).toBe(1);
  await dialog.screenshot({
    path: testInfo.outputPath('managed-session-hooks.png'),
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('does not render a mismatched catalog and can retry after permission failure @smoke', async ({
  page,
}) => {
  await registerManagedRoutes(page);
  let queries = 0;
  await page.route(
    `**/v1/agents/sessions/${sessionId}/hook-catalog`,
    async (route) => {
      queries++;
      if (queries === 1)
        return route.fulfill({
          status: 403,
          json: {
            error: { code: 'forbidden', request_id: 'hooks-read-request' },
          },
        });
      if (queries === 2)
        return route.fulfill({
          json: { ...hookCatalog, session_id: 'another-session' },
        });
      return route.fulfill({ json: { ...hookCatalog, catalogs: [] } });
    },
  );
  await (await openHooks(page)).click();
  const dialog = page.getByRole('dialog', { name: 'Hooks · Code review' });
  const retry = dialog.getByRole('button', { name: 'Try again' });
  await expect(dialog.getByRole('alert')).toContainText(
    'Could not load hook records.',
  );
  await expect(dialog.getByRole('alert')).toContainText('403');
  await expect(dialog.getByRole('alert')).toContainText('forbidden');
  await expect(dialog.getByRole('alert')).toContainText('hooks-read-request');
  await retry.click();
  await expect.poll(() => queries).toBe(2);
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('alert')).not.toContainText(
    'hooks-read-request',
  );
  await expect(dialog.getByText('review-shell')).toHaveCount(0);
  await retry.click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog.getByText('No results', { exact: false })).toBeVisible();
  expect(queries).toBe(3);
});
