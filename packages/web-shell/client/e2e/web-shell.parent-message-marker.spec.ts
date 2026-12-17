import { expect, test, type Page, type TestInfo } from './utils/test';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test.beforeEach(async ({ page }) => {
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() === 'GET')
      await route.fulfill({ json: { models: [] } });
    else await route.fallback();
  });
});

const PARENT_SESSION_ID = 'parent-session-e2e';

/** A user prompt stamped with the sender source annotation, as the daemon
 * replays it for a sub-session's first instruction. */
function sourcedUserEvent(
  text: string,
  id: number,
  origin?: 'agent' | 'user',
  options: { omitTitle?: boolean; sessionId?: string } = {},
): DaemonEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text },
        _meta: {
          promptId: `prompt-${id}`,
          inputAnnotations: [
            {
              type: 'source',
              sessionId: options.sessionId ?? PARENT_SESSION_ID,
              workspaceCwd: '/tmp/qwen-web-shell-e2e',
              ...(options.omitTitle ? {} : { title: 'Parent title' }),
              ...(origin ? { origin } : {}),
            },
          ],
        },
      },
    },
  };
}

function childSummary(
  scenario: { sessionId: string; workspaceCwd: string },
  parentSessionId = PARENT_SESSION_ID,
) {
  return [
    {
      sessionId: scenario.sessionId,
      workspaceCwd: scenario.workspaceCwd,
      displayName: 'Child session',
      parentSessionId,
    },
  ];
}

async function replay(
  page: Page,
  info: TestInfo,
  events: DaemonEvent[],
  options: { parentSessionId?: string } = {},
) {
  const scenario = createWebShellDaemonScenario({
    displayName: 'Child session',
    events,
  });
  // The status route reads the addressed entry from the session list; give the
  // current session a parent so the sender pill resolves the parent label.
  scenario.sessions = [
    ...childSummary(scenario, options.parentSessionId),
    {
      sessionId: PARENT_SESSION_ID,
      workspaceCwd: scenario.workspaceCwd,
      displayName: 'Parent title',
    },
  ];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=dark&lang=en`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Working on it.')).toBeVisible();
}

test('marks a parent-dispatched prompt and leaves a local prompt plain @smoke', async ({
  page,
}, info) => {
  await replay(page, info, [
    sourcedUserEvent('Dispatched instruction', 1, 'user'),
    assistantTextEvent('Working on it.', { id: 2 }),
    turnCompleteEvent('one', { id: 3 }),
    userTextEvent('My own follow-up', { id: 4, promptId: 'prompt-4' }),
    assistantTextEvent('Done.', { id: 5 }),
    turnCompleteEvent('two', { id: 6 }),
  ]);

  const pill = page.locator('[data-web-shell-user-sent-from]');
  await expect(pill).toHaveCount(1);
  await expect(pill).toContainText('Parent session · Parent title');
  // origin:user adds the person badge.
  await expect(pill).toContainText('Sent by person');
  // The host wires navigation, so the pill is an actionable button.
  await expect(pill).toHaveRole('button');

  const bubbles = page.locator('[data-web-shell-user-bubble]');
  await expect(bubbles).toHaveCount(2);
  await expect(bubbles.nth(0)).toHaveClass(/forwardedBubble/);
  await expect(bubbles.nth(1)).not.toHaveClass(/forwardedBubble/);
});

test('an agent dispatch carries no person badge @smoke', async ({
  page,
}, info) => {
  await replay(page, info, [
    sourcedUserEvent('Dispatched instruction', 1, 'agent'),
    assistantTextEvent('Working on it.', { id: 2 }),
    turnCompleteEvent('one', { id: 3 }),
  ]);
  const pill = page.locator('[data-web-shell-user-sent-from]');
  await expect(pill).toContainText('Parent session · Parent title');
  await expect(pill).not.toContainText('Sent by person');
});

test('title-less annotations resolve through the catalog, fall back to the short id, and open the sender @smoke', async ({
  page,
}, info) => {
  await replay(page, info, [
    sourcedUserEvent('Catalog dispatch', 1, 'agent', { omitTitle: true }),
    assistantTextEvent('Working on it.', { id: 2 }),
    turnCompleteEvent('one', { id: 3 }),
    sourcedUserEvent('Unknown dispatch', 4, 'agent', {
      omitTitle: true,
      sessionId: 'abcdefgh12345678',
    }),
    assistantTextEvent('Done.', { id: 5 }),
    turnCompleteEvent('two', { id: 6 }),
  ]);

  const pills = page.locator('[data-web-shell-user-sent-from]');
  await expect(pills).toHaveCount(2);
  await expect(pills.nth(0)).toContainText('Parent session · Parent title');
  await expect(pills.nth(1)).toContainText(
    'From qwen-web-shell-e2e · abcdefgh',
  );
  await expect(pills.nth(0)).toHaveRole('button');
  await pills.nth(0).click();
  await expect(page.getByTestId('session-panel')).toBeVisible();
});

test('a daemon-link remote caller stays static even when its workspace path collides with the local workspace @smoke', async ({
  page,
}, info) => {
  await replay(
    page,
    info,
    [
      sourcedUserEvent('Linked dispatch', 1, 'agent', {
        sessionId: 'caller-1',
      }),
      assistantTextEvent('Working on it.', { id: 2 }),
      turnCompleteEvent('one', { id: 3 }),
    ],
    { parentSessionId: 'daemon-link:grant-1:caller-1' },
  );

  const pill = page.locator('[data-web-shell-user-sent-from]');
  await expect(pill).toContainText('From qwen-web-shell-e2e · Parent title');
  expect(await pill.evaluate((element) => element.tagName)).toBe('DIV');
  await expect(page.getByTestId('session-panel')).toHaveCount(0);
});

test('a daemon-link remote caller stays static while its lineage is unresolved on cold start @smoke', async ({
  page,
}, info) => {
  const scenario = createWebShellDaemonScenario({
    displayName: 'Child session',
    events: [
      sourcedUserEvent('Linked dispatch', 1, 'agent', {
        sessionId: 'caller-1',
      }),
      assistantTextEvent('Working on it.', { id: 2 }),
      turnCompleteEvent('one', { id: 3 }),
    ],
  });
  scenario.sessions = [
    ...childSummary(scenario, 'daemon-link:grant-1:caller-1'),
    {
      sessionId: PARENT_SESSION_ID,
      workspaceCwd: scenario.workspaceCwd,
      displayName: 'Parent title',
    },
  ];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let statusHeld = 0;
  let sessionsHeld = 0;
  await page.route(/\/session\/[^/]+\/status(?:\?.*)?$/, async (route) => {
    statusHeld += 1;
    await held;
    await route.fallback();
  });
  await page.route(
    /\/(?:workspaces|workspace)\/[^/]+\/sessions(?:\?.*)?$/,
    async (route) => {
      sessionsHeld += 1;
      await held;
      await route.fallback();
    },
  );
  await page.goto(`/session/${scenario.sessionId}?theme=dark&lang=en`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Working on it.')).toBeVisible();
  await expect
    .poll(() => [statusHeld > 0, sessionsHeld > 0])
    .toEqual([true, true]);

  const pill = page.locator('[data-web-shell-user-sent-from]');
  await expect(pill).toContainText('From qwen-web-shell-e2e · Parent title');
  await expect(pill).toHaveJSProperty('tagName', 'DIV');
  await expect(page.getByTestId('session-panel')).toHaveCount(0);

  const statusSettled = page.waitForResponse((response) =>
    /\/session\/[^/]+\/status(?:\?.*)?$/.test(response.url()),
  );
  const sessionsSettled = page.waitForResponse((response) =>
    /\/(?:workspaces|workspace)\/[^/]+\/sessions(?:\?.*)?$/.test(
      response.url(),
    ),
  );
  release();
  await Promise.all([statusSettled, sessionsSettled]);
  await expect(pill).toHaveJSProperty('tagName', 'DIV');
  await expect(page.getByTestId('session-panel')).toHaveCount(0);
});

test('a local sender becomes actionable once its lineage resolves after cold start @smoke', async ({
  page,
}, info) => {
  const scenario = createWebShellDaemonScenario({
    displayName: 'Current session',
    events: [
      sourcedUserEvent('Local dispatch', 1, 'agent'),
      assistantTextEvent('Working on it.', { id: 2 }),
      turnCompleteEvent('one', { id: 3 }),
    ],
  });
  scenario.sessions = [
    {
      sessionId: scenario.sessionId,
      workspaceCwd: scenario.workspaceCwd,
      displayName: 'Current session',
    },
    {
      sessionId: PARENT_SESSION_ID,
      workspaceCwd: scenario.workspaceCwd,
      displayName: 'Parent title',
    },
  ];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let statusHeld = 0;
  let sessionsHeld = 0;
  await page.route(/\/session\/[^/]+\/status(?:\?.*)?$/, async (route) => {
    statusHeld += 1;
    await held;
    await route.fallback();
  });
  await page.route(
    /\/(?:workspaces|workspace)\/[^/]+\/sessions(?:\?.*)?$/,
    async (route) => {
      sessionsHeld += 1;
      await held;
      await route.fallback();
    },
  );
  await page.goto(`/session/${scenario.sessionId}?theme=dark&lang=en`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Working on it.')).toBeVisible();
  await expect
    .poll(() => [statusHeld > 0, sessionsHeld > 0])
    .toEqual([true, true]);

  const pill = page.locator('[data-web-shell-user-sent-from]');
  await expect(pill).toContainText('From qwen-web-shell-e2e · Parent title');
  await expect(pill).toHaveJSProperty('tagName', 'DIV');

  const statusSettled = page.waitForResponse((response) =>
    /\/session\/[^/]+\/status(?:\?.*)?$/.test(response.url()),
  );
  const sessionsSettled = page.waitForResponse((response) =>
    /\/(?:workspaces|workspace)\/[^/]+\/sessions(?:\?.*)?$/.test(
      response.url(),
    ),
  );
  release();
  await Promise.all([statusSettled, sessionsSettled]);
  await expect(pill).toHaveJSProperty('tagName', 'BUTTON');
  await pill.click();
  await expect(page.getByTestId('session-panel')).toBeVisible();
});
