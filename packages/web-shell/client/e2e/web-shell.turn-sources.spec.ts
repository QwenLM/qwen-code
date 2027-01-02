import { expect, test, type Page, type TestInfo } from './utils/test';
import type {
  DaemonEvent,
  DaemonSessionAttachmentReference,
  SessionSource,
} from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';
import { openSidebarSettings } from './utils/sidebar';

test.beforeEach(async ({ page }) => {
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() === 'GET')
      await route.fulfill({ json: { models: [] } });
    else await route.fallback();
  });
});

const shared: SessionSource = {
  id: 'a'.repeat(64),
  kind: 'link',
  title: 'Shared source',
  description: 'A source registered before this turn and reused explicitly.',
  locator: { type: 'url', url: 'https://example.test/shared' },
  createdAt: '2025-01-01T00:00:00Z',
  updatedAt: '2025-01-01T00:00:00Z',
};
const current: SessionSource = {
  ...shared,
  id: 'b'.repeat(64),
  title: 'Current source',
  description: 'The second source for this turn.',
  locator: { type: 'url', url: 'https://example.test/current' },
};
const unrelated: SessionSource = {
  ...shared,
  id: 'c'.repeat(64),
  title: 'Unassociated source',
  locator: { type: 'url', url: 'https://example.test/unassociated' },
};
const footer = '[data-web-shell-turn-sources-trigger]';
const popup = '[data-web-shell-turn-sources]';

async function openSources(page: Page, info: TestInfo) {
  let sources = [shared, current, unrelated];
  let revision = 1;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const record = (id: string, source: SessionSource, eventId: number) =>
    toolCallEvent(
      id,
      'record_source',
      { title: source.title, locator: source.locator },
      { id: eventId, rawOutput: { text: `Reference added: ${source.id}` } },
    );
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('First question', { id: 1 }),
      record('first-register', shared, 2),
      assistantTextEvent('First report without footnotes.', { id: 3 }),
      turnCompleteEvent('one', { id: 4 }),
      userTextEvent('Second question', { id: 5 }),
      record('reuse-shared', shared, 6),
      record('current-register', current, 7),
      assistantTextEvent(
        'Second report has one note[^a].\n\n[^a]: An explanatory footnote, separate from the source registry.',
        { id: 8 },
      ),
      turnCompleteEvent('two', { id: 9 }),
    ],
  });
  scenario.capabilities.features.push(
    'session_sources',
    'session_attachment_list',
  );
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.route('**/session/*/sources*', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ revision, sources }),
    }),
  );
  await page.route('**/session/*/attachments', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ attachments: [] }),
    }),
  );
  await page.goto(`/session/${scenario.sessionId}?theme=dark&lang=en`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('First report without footnotes.')).toBeVisible();
  await expect(page.locator(footer)).toHaveText(['1 source', '2 sources']);
  return {
    errors,
    async replace(next: SessionSource[]) {
      sources = next;
      revision += 1;
      await daemon.sendEvent({
        v: 1,
        type: 'source_changed',
        data: { sessionId: scenario.sessionId, revision },
      });
    },
  };
}

test('turn sources count explicit reuse independently of footnotes and open the existing preview', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1400, height: 1000 });
  const { errors } = await openSources(page, info);
  const button = page.locator(footer).last();
  await page.mouse.move(0, 0);
  await expect(button.locator('..')).toHaveCSS('opacity', '1');
  await button.hover();
  await expect(button.locator('..')).toHaveCSS('opacity', '1');
  const list = page.locator(popup);
  await expect(list).toBeVisible();
  await expect(list.locator('li')).toHaveCount(2);
  await expect(list).toContainText(shared.title);
  await expect(list).toContainText(current.title);
  await expect(list).not.toContainText(unrelated.title);
  expect(
    await list
      .locator('[tabindex="0"]')
      .evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBe(0);
  await expect(page.locator('[data-web-shell-footnote-trigger]')).toHaveCount(
    1,
  );
  await page.screenshot({
    path: info.outputPath('turn-sources-list.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await button.focus();
  await button.press('ArrowDown');
  const row = list.getByRole('button', {
    name: 'Open source Shared source',
    exact: true,
  });
  await expect(row).toBeFocused();
  await row.press('Enter');
  await expect(button).toBeFocused();
  await expect(list).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: shared.title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(shared.description!, { exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test('click-opened turn sources stay open when clicking does not transfer focus', async ({
  page,
}, info) => {
  const { errors } = await openSources(page, info);
  const button = page.locator(footer).last();
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await button.evaluate((element) =>
    element.addEventListener('mousedown', (event) => event.preventDefault(), {
      once: true,
    }),
  );
  await button.click();
  await expect(button).not.toBeFocused();
  await expect(page.locator(popup)).toBeVisible();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(350);
  await expect(page.locator(popup)).toBeVisible();
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await expect(page.locator(popup)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('source refresh drops deleted entries without borrowing unassociated sources or footnotes', async ({
  page,
}, info) => {
  const { errors, replace } = await openSources(page, info);
  await page.locator(footer).last().click();
  await expect(page.locator(popup).locator('li')).toHaveCount(2);
  await replace([shared, unrelated]);
  await expect(page.locator(footer)).toHaveText(['1 source', '1 source']);
  await expect(page.locator(popup).locator('li')).toHaveCount(1);
  await expect(page.locator(popup)).not.toContainText(current.title);
  await replace([unrelated]);
  await expect(page.locator(footer)).toHaveCount(0);
  await expect(page.locator(popup)).toHaveCount(0);
  await expect(page.locator('[data-web-shell-footnote-trigger]')).toHaveCount(
    1,
  );
  expect(errors).toEqual([]);
});

test('host sources match the session panel while the report keeps independent footnotes', async ({
  page,
}, info) => {
  test.skip(
    process.env['FOOTNOTE_BUILT'] === '1',
    'Host demo runs through the separately built transcript consumer.',
  );
  await page.goto('/e2e/footnote-citation-demo.html');
  const button = page.locator(footer);
  await expect(button).toHaveText('4 个来源');
  await expect(page.locator('[data-web-shell-footnote-trigger]')).toHaveText([
    '2',
    '',
  ]);
  await button.hover();
  await expect(page.locator(popup).locator('li')).toHaveCount(4);
  await expect(page.locator(popup)).toContainText('订单样例.csv');
  await expect(page.locator(popup)).not.toContainText('上一轮背景资料.pdf');
  await page
    .locator(popup)
    .getByRole('button', { name: '打开来源 订单样例.csv', exact: true })
    .click();
  await expect(page.locator('[data-demo-source-panel]')).toContainText(
    'data/orders.csv',
  );
  await expect(page.locator('[data-demo-source-panel]')).toContainText(
    '与会话来源面板使用同一条来源记录',
  );
  await page.getByRole('button', { name: '会话来源 5', exact: true }).click();
  await expect(page.locator('[data-demo-sources-panel] li')).toHaveCount(5);
  await page.screenshot({
    path: info.outputPath('turn-sources-host-demo.png'),
    fullPage: true,
    animations: 'disabled',
  });
});

test('attachment sources load and refresh without opening the environment panel', async ({
  page,
}, info) => {
  const attachment = (
    attachmentId: string,
  ): DaemonSessionAttachmentReference => ({
    type: 'resource',
    attachmentId,
    mimeType: 'text/plain',
    size: 5,
  });
  const first = attachment('first.txt');
  const second = attachment('second.txt');
  let attachments = [first];
  const uploaded = (
    content: DaemonSessionAttachmentReference,
    id: number,
  ): DaemonEvent => ({
    id,
    v: 1,
    type: 'session_update',
    data: { update: { sessionUpdate: 'user_message_chunk', content } },
  });
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Read the first attachment', { id: 1 }),
      uploaded(first, 2),
      assistantTextEvent('The first attachment report.', { id: 3 }),
      turnCompleteEvent('one', { id: 4 }),
    ],
  });
  scenario.capabilities.features.push('session_attachment_list');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.route('**/session/*/attachments', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ attachments }),
    }),
  );
  await page.goto(`/session/${scenario.sessionId}?theme=dark&lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.locator(footer)).toHaveText(['1 source']);
  await page.locator(footer).hover();
  await expect(page.locator(popup)).toContainText('first.txt');
  await page.keyboard.press('Escape');
  await expect(page.locator(popup)).toHaveCount(0);

  attachments = [first, second];
  await daemon.sendEvent(
    userTextEvent('Reuse the first and read the second', { id: 5 }),
  );
  await daemon.sendEvent(uploaded(first, 6));
  await daemon.sendEvent(uploaded(second, 7));
  await daemon.sendEvent(
    assistantTextEvent('Both attachments report.', { id: 8 }),
  );
  await daemon.sendEvent(turnCompleteEvent('two', { id: 9 }));
  await expect(page.locator(footer)).toHaveText(['1 source', '2 sources']);
  await page.locator(footer).last().hover();
  await expect(page.locator(popup).locator('li')).toHaveCount(2);
  await expect(page.locator(popup)).toContainText('second.txt');
  for (const panel of await page.getByTestId('environment-panel').all()) {
    await expect(panel).not.toBeVisible();
  }
  await page.screenshot({
    path: info.outputPath('turn-attachment-sources.png'),
    animations: 'disabled',
  });
});

interface DeferredGate<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): DeferredGate<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function setupRemoteSessionSources(page: Page, info: TestInfo) {
  const remoteAOrigin = 'http://remote-a.test';
  const remoteBOrigin = 'http://remote-b.test';
  const sources: SessionSource[] = [
    {
      id: '1'.repeat(64),
      kind: 'session',
      title: 'Linked Session A',
      locator: {
        type: 'session',
        scope: 'remote',
        daemonLink: 'devbox-a',
        sessionId: 'remote-session-a',
        workspaceId: 'ws-remote-a',
        workspaceGeneration: 'gen-remote-a',
      },
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    },
    {
      id: '2'.repeat(64),
      kind: 'session',
      title: 'Linked Session B',
      locator: {
        type: 'session',
        scope: 'remote',
        daemonLink: 'devbox-b',
        sessionId: 'remote-session-b',
        workspaceId: 'ws-remote-b',
        workspaceGeneration: 'gen-remote-b',
      },
      createdAt: '2026-12-01T00:00:01Z',
      updatedAt: '2026-12-01T00:00:01Z',
    },
  ];
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Inspect linked remote sessions', { id: 1 }),
      assistantTextEvent('Parent session ready.', { id: 2 }),
      turnCompleteEvent('parent', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push(
    'session_sources',
    'session_source_sessions',
  );
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.addInitScript(
    ([a, b]) => {
      window.localStorage.setItem(
        'qwen-remote-connections',
        JSON.stringify([a, b]),
      );
    },
    [remoteAOrigin, remoteBOrigin],
  );
  await page.route('**/session/*/sources*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ revision: 1, sources }),
    }),
  );

  let nextGateA: {
    entered: DeferredGate<void>;
    gate: DeferredGate<Array<Record<string, unknown>>>;
    fulfilled: DeferredGate<void>;
  } | null = null;
  const remoteALoads: string[] = [];
  const corsHeaders = { 'access-control-allow-origin': '*' };

  await page.route(`${remoteAOrigin}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...corsHeaders,
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': '*',
        },
      });
      return;
    }
    if (url.pathname === '/capabilities') {
      const armed = nextGateA;
      if (armed) {
        nextGateA = null;
        armed.entered.resolve();
        const workspaces = await armed.gate.promise;
        await route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            v: 1,
            daemonId: 'remote-a',
            features: [],
            workspaces,
          }),
        });
        armed.fulfilled.resolve();
        return;
      }
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          v: 1,
          daemonId: 'remote-a',
          features: [],
          workspaces: [
            {
              id: 'ws-remote-a',
              cwd: '/srv/remote-a',
              workspaceGeneration: 'gen-remote-a',
              trusted: true,
              primary: true,
            },
          ],
        }),
      });
      return;
    }
    if (url.pathname === '/session/remote-session-a/load') {
      remoteALoads.push(url.pathname);
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          v: 1,
          sessionId: 'remote-session-a',
          workspaceCwd: '/srv/remote-a',
        }),
      });
      return;
    }
    if (url.pathname === '/session/remote-session-a/events') {
      const replayEvents = [
        assistantTextEvent('Transcript from Remote A', { id: 1 }),
        turnCompleteEvent('remote-a', { id: 2 }),
        replayCompleteEvent({
          sessionId: 'remote-session-a',
          replayedCount: 2,
        }),
      ];
      await route.fulfill({
        status: 200,
        headers: {
          ...corsHeaders,
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        },
        body: replayEvents
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(''),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: corsHeaders,
      contentType: 'application/json',
      body: '{}',
    });
  });

  await page.route(`${remoteBOrigin}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...corsHeaders,
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': '*',
        },
      });
      return;
    }
    if (url.pathname === '/capabilities') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          v: 1,
          daemonId: 'remote-b',
          features: [],
          workspaces: [
            {
              id: 'ws-remote-b',
              cwd: '/srv/remote-b',
              workspaceGeneration: 'gen-remote-b',
              trusted: true,
              primary: true,
            },
          ],
        }),
      });
      return;
    }
    if (url.pathname === '/session/remote-session-b/load') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          v: 1,
          sessionId: 'remote-session-b',
          workspaceCwd: '/srv/remote-b',
        }),
      });
      return;
    }
    if (url.pathname === '/session/remote-session-b/events') {
      const replayEvents = [
        assistantTextEvent('Transcript from Remote B', { id: 1 }),
        turnCompleteEvent('remote-b', { id: 2 }),
        replayCompleteEvent({
          sessionId: 'remote-session-b',
          replayedCount: 2,
        }),
      ];
      await route.fulfill({
        status: 200,
        headers: {
          ...corsHeaders,
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        },
        body: replayEvents
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(''),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: corsHeaders,
      contentType: 'application/json',
      body: '{}',
    });
  });

  await page.goto(
    `/session/${scenario.sessionId}?theme=dark&lang=en&fanout=${encodeURIComponent(remoteAOrigin)}&fanout=${encodeURIComponent(remoteBOrigin)}`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Parent session ready.')).toBeVisible();
  await page.locator('[data-web-shell-environment-toggle]').click();
  const sourcesSection = page.getByTestId('sources-section');
  await expect(sourcesSection).toBeVisible();

  const waitForFrames = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );

  const ensureSourcesVisible = async () => {
    if (!(await sourcesSection.isVisible())) {
      await page.locator('[data-web-shell-environment-toggle]').click();
    }
    await expect(sourcesSection).toBeVisible();
  };

  return {
    sourcesSection,
    ensureSourcesVisible,
    remoteALoads,
    armGateA() {
      const entered = createDeferred<void>();
      const gate = createDeferred<Array<Record<string, unknown>>>();
      const fulfilled = createDeferred<void>();
      nextGateA = { entered, gate, fulfilled };
      return {
        waitEntered: () => entered.promise,
        release: async (workspaces: Array<Record<string, unknown>>) => {
          gate.resolve(workspaces);
          await fulfilled.promise;
        },
      };
    },
    waitForFrames,
  };
}

test('delayed remote session lookup from Sources does not override a newer selection', async ({
  page,
}, info) => {
  const {
    sourcesSection,
    ensureSourcesVisible,
    remoteALoads,
    armGateA,
    waitForFrames,
  } = await setupRemoteSessionSources(page, info);
  const unavailableToast = page
    .locator('[data-web-shell-toast]')
    .filter({ hasText: /devbox-a/ });

  // Late match for A after B loads must not take over the active side-panel tab.
  const matchGate = armGateA();
  await sourcesSection
    .getByRole('button', { name: 'Open session Linked Session A' })
    .click();
  await matchGate.waitEntered();
  await sourcesSection
    .getByRole('button', { name: 'Open session Linked Session B' })
    .click();
  await expect(page.getByText('Transcript from Remote B')).toBeVisible();

  await matchGate.release([
    {
      id: 'ws-remote-a',
      cwd: '/srv/remote-a',
      workspaceGeneration: 'gen-remote-a',
      trusted: true,
      primary: true,
    },
  ]);
  await waitForFrames();

  await expect(
    page.getByRole('tablist', { name: 'Right panel' }).getByRole('tab'),
  ).toHaveCount(1);
  await expect(page.getByText('Transcript from Remote B')).toBeVisible();
  await expect(page.getByText('Transcript from Remote A')).toHaveCount(0);
  expect(remoteALoads).toEqual([]);
  await expect(unavailableToast).toHaveCount(0);

  // Late miss for A after B is selected must not show an outdated notice.
  await ensureSourcesVisible();
  const missGate = armGateA();
  await sourcesSection
    .getByRole('button', { name: 'Open session Linked Session A' })
    .click();
  await missGate.waitEntered();
  await sourcesSection
    .getByRole('button', { name: 'Open session Linked Session B' })
    .click();
  await expect(page.getByText('Transcript from Remote B')).toBeVisible();

  await missGate.release([]);
  await waitForFrames();

  await expect(
    page.getByRole('tablist', { name: 'Right panel' }).getByRole('tab'),
  ).toHaveCount(1);
  await expect(page.getByText('Transcript from Remote B')).toBeVisible();
  await expect(unavailableToast).toHaveCount(0);
});

test('switching to Settings mid-lookup suppresses stale remote session outcomes and preserves fresh clicks on return', async ({
  page,
}, info) => {
  // Expanding Home during Back can cross the dock breakpoint and close Sources.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const {
    sourcesSection,
    ensureSourcesVisible,
    remoteALoads,
    armGateA,
    waitForFrames,
  } = await setupRemoteSessionSources(page, info);
  const unavailableToast = page
    .locator('[data-web-shell-toast]')
    .filter({ hasText: /devbox-a/ });

  // Late match after switching to Settings must not open the side panel.
  const matchGate = armGateA();
  await sourcesSection
    .getByRole('button', { name: 'Open session Linked Session A' })
    .click();
  await matchGate.waitEntered();
  await openSidebarSettings(page);
  await expect(
    page.getByRole('navigation', { name: 'Settings' }),
  ).toBeVisible();

  await matchGate.release([
    {
      id: 'ws-remote-a',
      cwd: '/srv/remote-a',
      workspaceGeneration: 'gen-remote-a',
      trusted: true,
      primary: true,
    },
  ]);
  await waitForFrames();

  await expect(page.getByText('Transcript from Remote A')).toHaveCount(0);
  expect(remoteALoads).toEqual([]);
  await expect(unavailableToast).toHaveCount(0);

  // Return to parent, start another lookup that misses, switch to Settings before it finishes.
  await page.getByRole('button', { name: /^back$/i }).click();
  await expect(page.getByText('Parent session ready.')).toBeVisible();
  await ensureSourcesVisible();

  const missGate = armGateA();
  await sourcesSection
    .getByRole('button', { name: 'Open session Linked Session A' })
    .click();
  await missGate.waitEntered();
  await openSidebarSettings(page);
  await expect(
    page.getByRole('navigation', { name: 'Settings' }),
  ).toBeVisible();

  await missGate.release([]);
  await waitForFrames();
  await expect(unavailableToast).toHaveCount(0);

  // Returning to the parent session: a fresh miss shows the notice and a fresh match opens A.
  await page.getByRole('button', { name: /^back$/i }).click();
  await expect(page.getByText('Parent session ready.')).toBeVisible();
  await ensureSourcesVisible();
  const freshMissGate = armGateA();
  await sourcesSection
    .getByRole('button', { name: 'Open session Linked Session A' })
    .click();
  await freshMissGate.waitEntered();
  await freshMissGate.release([]);
  await expect(unavailableToast).toHaveCount(1);

  await sourcesSection
    .getByRole('button', { name: 'Open session Linked Session A' })
    .click();
  await expect(page.getByText('Transcript from Remote A')).toBeVisible();
});
