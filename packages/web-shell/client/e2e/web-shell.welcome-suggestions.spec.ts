import { expect, test, type Page } from './utils/test';
import type {
  DaemonWorkspaceCapability,
  DaemonWorkspaceGenerationEvent,
} from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const harnessPath = '/e2e/welcome-suggestions-harness.html';
const workspaces = [
  {
    id: 'ws-a',
    cwd: '/welcome/a',
    primary: true,
    trusted: true,
    displayName: 'Workspace A',
  },
  {
    id: 'ws-b',
    cwd: '/welcome/b',
    primary: false,
    trusted: true,
    displayName: 'Workspace B',
  },
] as const;

const editor = (page: Page) =>
  page.locator('[data-web-shell-composer-editor] .cm-content').first();
const refreshButton = (page: Page) =>
  page.getByRole('button', { name: 'Refresh suggestions' });
const currentScope = (page: Page) =>
  page.getByTestId('welcome-suggestions-workspace');
const defaultList = (page: Page) =>
  page.getByRole('list', { name: 'Task suggestions' });

async function openHarness(
  page: Page,
  baseURL: string,
  {
    supported = true,
    workspaceRegistration,
    render,
    refreshOnBlur,
    beforeCatalog,
    generate = async (workspaceId: string) =>
      suggestionEvents(
        JSON.stringify([
          {
            title: `Next task for ${workspaceId}`,
            prompt: 'Continue the work',
          },
        ]),
      ),
  }: {
    supported?: boolean;
    workspaceRegistration?: Partial<
      Pick<DaemonWorkspaceCapability, 'trusted' | 'kind'>
    >;
    render?: 'custom';
    refreshOnBlur?: boolean;
    beforeCatalog?: () => Promise<void>;
    generate?: (
      workspaceId: string,
    ) => Promise<DaemonWorkspaceGenerationEvent[]>;
  } = {},
) {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: workspaces[0].cwd,
  });
  scenario.capabilities.workspaces = [
    { ...workspaces[0], ...workspaceRegistration },
    workspaces[1],
  ];
  scenario.capabilities.features.push(
    'multi_workspace_sessions',
    'session_last_user_prompt_sort',
  );
  if (supported)
    scenario.capabilities.features.push('workspace_generation_options');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const generationRequests: unknown[] = [];
  const catalogRequests: unknown[] = [];
  await page.route('**/sessions/catalog', async (route) => {
    const request = route.request().postDataJSON() as {
      workspaces: { workspace: string }[];
      options: { sortBy?: string };
    };
    if (request.options?.sortBy !== 'lastUserPromptAt') {
      await route.fallback();
      return;
    }
    catalogRequests.push(request);
    await beforeCatalog?.();
    const target = workspaces.find(
      ({ id }) => id === request.workspaces[0]?.workspace,
    );
    expect(target).toBeDefined();
    const { id, cwd } = target!;
    await route.fulfill({
      json: {
        workspaces: [
          {
            workspace: id,
            workspaceId: id,
            cwd,
            sessions: [
              {
                sessionId: 'subtask',
                workspaceCwd: cwd,
                parentSessionId: 'parent',
                displayName: 'Excluded child',
                lastUserPromptAt: '2026-12-02T00:00:00Z',
              },
              ...Array.from({ length: 9 }, (_, index) => ({
                workspaceCwd: cwd,
                sessionId: `${id}-${index + 1}`,
                displayName: `Task ${index + 1} of ${id}`,
                lastUserPromptAt: new Date(
                  Date.UTC(2026, 11, 1, 23 - index),
                ).toISOString(),
              })),
            ],
            hasMore: false,
          },
        ],
      },
    });
  });
  await page.route('**/workspace/generate', async (route) => {
    const body = route.request().postDataJSON() as { workspaceId: string };
    generationRequests.push(body);
    await route.fulfill({
      contentType: 'text/event-stream',
      body: (await generate(body.workspaceId))
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(''),
    });
  });
  const params = new URLSearchParams({
    workspaceId: workspaces[0].id,
    ...(render && { render }),
    ...(refreshOnBlur && { refreshOnBlur: 'true' }),
  });
  await page.goto(`${harnessPath}?${params}`);
  await expect(editor(page)).toBeEditable();
  return { daemon, generationRequests, catalogRequests };
}

function suggestionEvents(output: string): DaemonWorkspaceGenerationEvent[] {
  const shared = { v: 1, requestId: 'welcome' } as const;
  const model = { modelSource: 'fast', model: 'mock-fast' } as const;
  return [
    { ...shared, ...model, type: 'started' },
    { ...shared, type: 'delta', seq: 0, text: output },
    { ...shared, ...model, type: 'done' },
  ];
}

async function switchWorkspace(page: Page, label: string, id: string) {
  const row = page.locator('[data-web-shell-composer-context-row]');
  await row.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByRole('menuitemradio', { name: label }).click();
  await expect(currentScope(page)).toHaveText(id);
}

test('isolates late refreshes and restores cache after remount and reload', async ({
  page,
  baseURL,
}) => {
  let releaseFirst: () => void = () => {};
  const firstResponse = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const { daemon, generationRequests, catalogRequests } = await openHarness(
    page,
    baseURL!,
    {
      generate: async (workspaceId) => {
        if (workspaceId === 'ws-a') await firstResponse;
        return suggestionEvents(
          JSON.stringify([
            {
              title: `Improve ${workspaceId}`,
              prompt: `Continue in ${workspaceId}`,
            },
          ]),
        );
      },
    },
  );
  await expect(currentScope(page)).toHaveText('ws-a');
  await expect(defaultList(page)).toHaveCount(0);
  expect(generationRequests).toHaveLength(0);
  expect(catalogRequests).toHaveLength(0);

  await refreshButton(page).click();
  await expect.poll(() => generationRequests.length).toBe(1);
  await refreshButton(page).click();
  await switchWorkspace(page, 'Workspace B', 'ws-b');
  await expect(defaultList(page)).toHaveCount(0);
  await refreshButton(page).click();
  await expect(defaultList(page)).toContainText('Improve ws-b');
  const late = page.waitForResponse(
    (response) =>
      response.request().postData()?.includes('"workspaceId":"ws-a"') ===
        true && response.url().endsWith('/workspace/generate'),
  );
  releaseFirst();
  await late;
  await expect(defaultList(page)).toContainText('Improve ws-b');
  await expect(defaultList(page)).not.toContainText('Improve ws-a');

  await switchWorkspace(page, 'Workspace A', 'ws-a');
  await expect(defaultList(page)).toContainText('Improve ws-a');
  await refreshButton(page).click();
  await page.getByRole('button', { name: 'Unmount Web Shell' }).click();
  await expect(editor(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Mount Web Shell' }).click();
  await expect(defaultList(page)).toContainText('Improve ws-a');
  await page.reload();
  await expect(defaultList(page)).toContainText('Improve ws-a');

  expect(generationRequests).toHaveLength(2);
  expect(catalogRequests).toHaveLength(2);
  for (const [index, { id, displayName }] of workspaces.entries()) {
    expect(catalogRequests[index]).toMatchObject({
      workspaces: [{ workspace: id }],
      options: {
        archiveState: 'active',
        sourceType: 'default',
        sortBy: 'lastUserPromptAt',
      },
    });
    const body = generationRequests[index] as { prompt: string };
    expect(body).toEqual({
      prompt: expect.any(String),
      workspaceId: id,
      modelPolicy: 'fast-only',
    });
    const input = JSON.parse(body.prompt.split('\n').at(-1)!);
    expect(input).toMatchObject({
      hostContext: `Host context for ${displayName}`,
      recentTasks: Array.from({ length: 8 }, (_, task) => ({
        title: `Task ${task + 1} of ${id}`,
      })),
    });
  }
  expect(
    daemon.requests.filter(
      ({ method, path }) => method === 'POST' && path === '/session',
    ),
  ).toHaveLength(0);

  await page.goto(`${harnessPath}?workspaceId=ws-a&contextKey=another-account`);
  await expect(currentScope(page)).toHaveText('ws-a');
  await expect(defaultList(page)).toHaveCount(0);
  expect(generationRequests).toHaveLength(2);
});

test('preserves an expired result on failure and caches a valid empty result', async ({
  page,
  baseURL,
}) => {
  const now = new Date('2026-12-02T10:00:00Z');
  await page.clock.setFixedTime(now);
  const replies: DaemonWorkspaceGenerationEvent[][] = [
    suggestionEvents('[{"title":"Old result","prompt":"Continue the work"}]'),
    [
      {
        v: 1,
        type: 'error',
        code: 'fast_model_unavailable',
        message: 'Unconfigured',
      },
    ],
    suggestionEvents('[{"title":"Invalid","prompt":" "}]'),
    suggestionEvents('[{"title":"Missing done","prompt":"Uncommitted"}]').slice(
      0,
      -1,
    ),
    suggestionEvents('[]'),
  ];
  const { generationRequests } = await openHarness(page, baseURL!, {
    generate: async () => replies.shift()!,
  });
  await refreshButton(page).click();
  await expect(defaultList(page)).toContainText('Old result');
  await page.clock.setFixedTime(new Date(now.getTime() + 3_600_000));
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = page.waitForResponse('**/workspace/generate');
    await refreshButton(page).click();
    // The SDK cancels the SSE body after the terminal event, which can make
    // the browser report the request as aborted before it finishes.
    await response;
    await expect(refreshButton(page)).toHaveAttribute('aria-busy', 'false');
    await expect(defaultList(page)).toContainText('Old result');
  }
  await refreshButton(page).click();
  await expect(defaultList(page)).toHaveCount(0);
  await page.reload();
  await expect(currentScope(page)).toHaveText('ws-a');
  await refreshButton(page).click();
  await expect(refreshButton(page)).toHaveAttribute('aria-busy', 'false');
  expect(generationRequests).toHaveLength(5);
});

test('refreshes suggestions without native AbortSignal.any', async ({
  page,
  baseURL,
}) => {
  await page.addInitScript(() => Reflect.deleteProperty(AbortSignal, 'any'));
  const { generationRequests } = await openHarness(page, baseURL!);
  await refreshButton(page).click();
  await expect(defaultList(page)).toContainText('Next task for ws-a');
  expect(generationRequests).toEqual([
    expect.objectContaining({
      prompt: expect.stringContaining('Host context for Workspace A'),
    }),
  ]);
});

test('finishes a host refresh after the original shell unmounts', async ({
  page,
  baseURL,
}) => {
  let releaseCatalog: () => void = () => {};
  const catalogReady = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });
  const { catalogRequests, generationRequests } = await openHarness(
    page,
    baseURL!,
    {
      refreshOnBlur: true,
      beforeCatalog: () => catalogReady,
    },
  );
  await expect(currentScope(page)).toHaveText('ws-a');
  expect(catalogRequests).toHaveLength(0);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect.poll(() => catalogRequests.length).toBe(1);

  await page.getByRole('button', { name: 'Unmount Web Shell' }).click();
  await expect(editor(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Mount Web Shell' }).click();
  await expect(currentScope(page)).toHaveText('ws-a');
  await refreshButton(page).click();
  releaseCatalog();
  await expect(defaultList(page)).toContainText('Next task for ws-a');
  expect(catalogRequests).toHaveLength(1);
  expect(generationRequests).toHaveLength(1);
});

for (const [reason, options] of [
  ['the daemon lacks generation options', { supported: false }],
  ['the workspace is untrusted', { workspaceRegistration: { trusted: false } }],
  ['the workspace is live', { workspaceRegistration: { kind: 'live' } }],
] as const) {
  test(`skips suggestion work when ${reason}`, async ({ page, baseURL }) => {
    const { generationRequests, catalogRequests } = await openHarness(
      page,
      baseURL!,
      options,
    );
    await expect(page.getByTestId('welcome-suggestions-connection')).toHaveText(
      'connected',
    );
    await expect(currentScope(page)).toHaveText('none');
    await expect(refreshButton(page)).toBeDisabled();
    await expect(defaultList(page)).toHaveCount(0);
    expect(generationRequests).toHaveLength(0);
    expect(catalogRequests).toHaveLength(0);
  });
}

test('keeps an unsent shell command when a suggestion is selected', async ({
  page,
  baseURL,
}) => {
  const { daemon } = await openHarness(page, baseURL!);
  await refreshButton(page).click();
  const card = defaultList(page).getByRole('button', {
    name: 'Next task for ws-a',
  });
  await expect(card).toBeVisible();
  await editor(page).press('!');
  await editor(page).fill('echo unsent');
  await card.click();
  await expect(
    page.getByText('Exit shell mode to use a task suggestion.'),
  ).toBeVisible();
  await expect(editor(page)).toHaveText('echo unsent');
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('opens the full welcome suggestion tooltip immediately', async ({
  page,
  baseURL,
}) => {
  const title = 'Review reporting scopes';
  const description = 'Compare totals across the selected datasets.';
  const plainTitle = 'Check the quality report';
  await openHarness(page, baseURL!, {
    generate: async () =>
      suggestionEvents(
        JSON.stringify([
          { title, description, prompt: 'Review the reporting scopes' },
          { title: plainTitle, prompt: 'Review the quality report' },
        ]),
      ),
  });
  await refreshButton(page).click();

  const card = defaultList(page).getByRole('button', { name: title });
  const tooltip = page.locator(
    '[data-web-shell-portal-root] [data-slot="tooltip-content"]',
  );
  await expect(card).toBeVisible();
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 10_000);
  await card.hover();
  await page.clock.runFor(16);
  await expect(card).not.toHaveAttribute('title');
  await expect(tooltip).toBeVisible();
  await expect(tooltip.getByRole('tooltip')).toHaveText(
    `${title} — ${description}`,
  );
  await page.clock.resume();
  await page.mouse.move(1, 1, { steps: 5 });
  await expect(tooltip).toBeHidden();

  const plainCard = defaultList(page).getByRole('button', { name: plainTitle });
  await plainCard.focus();
  await expect(tooltip.getByRole('tooltip')).toHaveText(plainTitle);
  await plainCard.press('Escape');
  await expect(tooltip).toBeHidden();
  await expect(plainCard).toBeFocused();
});

for (const render of [undefined, 'custom'] as const) {
  test(`inserts an editable draft with the ${render ?? 'default'} renderer`, async ({
    page,
    baseURL,
  }) => {
    const { daemon } = await openHarness(page, baseURL!, { render });
    await refreshButton(page).click();
    const card = page.getByRole('button', {
      name: `${render ? 'Use ' : ''}Next task for ws-a`,
    });
    await expect(card).toBeVisible();
    await editor(page).fill('Draft before suggestion');
    await card.click();
    await expect(editor(page)).toHaveText('Continue the work');
    expect(daemon.promptRequests()).toHaveLength(0);
    expect(
      daemon.requests.filter(
        ({ method, path }) => method === 'POST' && path === '/session',
      ),
    ).toHaveLength(0);

    await editor(page).press('Control+r');
    const search = page.locator('[data-web-shell-composer-history-search]');
    await search.fill('Draft before suggestion');
    await search.press('Tab');
    await expect(editor(page)).toHaveText('Draft before suggestion');
    await card.click();
    await expect(editor(page)).toHaveText('Continue the work');
    await editor(page).fill('Continue the work with edited details');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    await expect(currentScope(page)).toHaveText('none');
    expect(daemon.promptRequests()[0]?.body).toMatchObject({
      prompt: [{ type: 'text', text: 'Continue the work with edited details' }],
    });
  });
}
