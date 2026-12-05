import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { JavaAgentSession } from '../components/managed/java-managed-agent-client';

const sessionId = 'b8c3e298-2f0d-4663-9380-9b39cb347dcc';

function makeSession(
  capabilities: JavaAgentSession['capabilities'],
): JavaAgentSession {
  return {
    sessionId,
    agentId: 'agent-a',
    title: 'Code review',
    status: 'closed',
    createdAt: 1,
    updatedAt: 1,
    lastSequence: 0,
    capabilities,
  };
}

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

async function registerManagedRoutes(
  page: Page,
  session: JavaAgentSession,
  hooksResponse: 'catalog' | 'notFound',
): Promise<() => number> {
  let queries = 0;
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/sessions/get')) {
      return route.fulfill({ json: session });
    }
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
    if (path.endsWith('/session-hooks/query')) {
      expect(route.request().method()).toBe('POST');
      expect(route.request().postDataJSON()).toEqual({ sessionId });
      queries++;
      if (hooksResponse === 'notFound') {
        return route.fulfill({ status: 404, json: { error: 'not_found' } });
      }
      return route.fulfill({ json: hookCatalog });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });
  return () => queries;
}

test('opens the advertised read-only Hooks catalog from Session actions @smoke', async ({
  page,
}, testInfo) => {
  const session = makeSession({
    tasks: false,
    artifacts: false,
    actions: false,
  });
  const queries = await registerManagedRoutes(page, session, 'catalog');

  await page.goto(`/e2e/fixtures/managed-usability.html?session=${sessionId}`);
  const menu = page
    .getByRole('button', { name: 'Session actions: Code review' })
    .first();
  const hooks = page.getByRole('menuitem', { name: 'Hooks', exact: true });
  await menu.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(hooks).toHaveCount(0);
  await page.keyboard.press('Escape');

  session.capabilities.hooks = true;
  await page.reload();
  await menu.click();
  await expect(hooks).toBeVisible();
  expect(queries()).toBe(0);
  await hooks.click();
  const dialog = page.getByRole('dialog', { name: 'Hooks · Code review' });
  await expect(dialog.getByText('review-shell')).toBeVisible();
  await expect(dialog.getByText('BeforeTool · prompt')).toBeVisible();
  await expect(dialog.getByText('shell', { exact: true })).toBeVisible();
  expect(queries()).toBe(1);
  await dialog.screenshot({
    path: testInfo.outputPath('managed-session-hooks.png'),
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('shows the retry state when the Hooks catalog endpoint is absent @smoke', async ({
  page,
}) => {
  const session = makeSession({
    tasks: false,
    artifacts: false,
    actions: false,
    hooks: true,
  });
  await registerManagedRoutes(page, session, 'notFound');

  await page.goto(`/e2e/fixtures/managed-usability.html?session=${sessionId}`);
  const menu = page
    .getByRole('button', { name: 'Session actions: Code review' })
    .first();
  await menu.click();
  await page.getByRole('menuitem', { name: 'Hooks', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Hooks · Code review' });
  await expect(dialog.getByRole('alert')).toContainText(
    'Could not load hook records.',
  );
  await expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible();
});
