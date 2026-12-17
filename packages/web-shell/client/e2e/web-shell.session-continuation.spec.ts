import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const sessionId = '615bc15c-be86-4b1a-9ceb-efebbdaffbaa';
const cwd = '/workspace/storefront';
const title = '优化首页加载性能';
const prompt = '请先阅读原会话，从上次停下的地方继续。';

async function openChat(page: Page, info: TestInfo, count = 10, dark = false) {
  const scenario = createWebShellDaemonScenario({
    sessionId,
    workspaceCwd: cwd,
    displayName: title,
    gitStatus: { v: 2, workspaceCwd: cwd, branch: 'main' },
    settings: {
      settings: [
        {
          key: 'worktree.defaultForNewSessions',
          type: 'boolean',
          label: 'Default Worktree For New Web Shell Sessions',
          category: 'Advanced',
          requiresRestart: false,
          default: true,
          values: { effective: true },
        },
      ],
    },
    state: { _meta: { contextSummaryCount: count } },
    capabilities: {
      features: [
        ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
        'session_references',
        'workspace_qualified_rest_core',
      ],
      workspaces: [{ id: 'primary', cwd, trusted: true, primary: true }],
    },
    events: [
      userTextEvent('首页首次打开还是有点慢，帮我看一下。', { id: 1 }),
      assistantTextEvent(
        '首页首屏的商品列表和推荐内容原来是串行加载的。我把这两个请求改成了并行加载，并保留了缓存。\n\n下一步需要验证缓存命中率，再对比首次访问和重复访问的加载时间。',
        { id: 2 },
      ),
      turnCompleteEvent('review', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.route('**/turn-index*', (route) =>
    route.fulfill({
      json: {
        v: 1,
        sessionId,
        snapshot: '1',
        start: 0,
        totalTurns: 1,
        turns: [],
      },
    }),
  );
  await page.goto(
    `/session/${sessionId}?language=zh-CN&theme=${dark ? 'dark' : 'light'}`,
  );
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId, replayedCount: scenario.events.length }),
  );
  const editor = page.locator(
    '[data-web-shell-composer-editor] .cm-content, textarea[data-web-shell-composer-editor]',
  );
  await expect(editor).toBeVisible();
  const report = (count: number, id: number) =>
    daemon.sendEvent({
      id,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'session_info_update',
          _meta: { contextSummaryCount: count },
        },
      },
    });
  return {
    report,
    daemon,
    editor,
    reminder: page.getByTestId('long-session-reminder'),
  };
}

for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'desktop', () => {
    test.use({
      hasTouch: touch,
      viewport: touch
        ? { width: 390, height: 844 }
        : { width: 1280, height: 820 },
    });
    test('long session continuation waits for explicit send', async ({
      page,
    }, info) => {
      const { daemon, editor, reminder } = await openChat(
        page,
        info,
        10,
        touch,
      );
      await expect(reminder).toBeVisible();
      await page.screenshot({
        animations: 'disabled',
        path: info.outputPath('reminder.png'),
      });
      await reminder.getByRole('button', { name: '新建会话' }).click();
      await expect(page).toHaveURL((url) => url.pathname === '/');
      const remove = page.getByRole('button', { name: `移除 ${title}` });
      await expect(remove).toBeVisible();
      if (touch) await expect(editor).toHaveValue(prompt);
      else await expect(editor).toHaveText(prompt);
      expect(daemon.promptRequests()).toHaveLength(0);
      await page.screenshot({
        animations: 'disabled',
        path: info.outputPath('draft.png'),
      });
      if (touch) {
        await remove.click();
        await expect(editor).toHaveValue('');
      } else {
        await expect(page.getByTestId('git-mode-chip')).toBeVisible();
        await editor.press('Enter');
        await expect.poll(() => daemon.promptRequests().length).toBe(1);
        const create = daemon.requests.find(
          (r) => r.method === 'POST' && r.path.endsWith('/session'),
        );
        expect(create?.body).toMatchObject({ cwd });
        expect(create?.body).not.toHaveProperty('worktree');
        expect(create?.body).not.toHaveProperty('branch');
        const reference = `@session:${sessionId}`;
        expect(daemon.promptRequests()[0].body).toMatchObject({
          _meta: {
            inputAnnotations: [
              {
                start: 0,
                end: reference.length,
                text: reference,
                reference: { id: reference },
              },
            ],
          },
        });
        expect(JSON.stringify(daemon.promptRequests()[0].body)).toContain(
          reference,
        );
        expect(JSON.stringify(daemon.promptRequests()[0].body)).toContain(
          prompt,
        );
      }
    });
  });
}

test('long session continuation honors milestones, dismissal and rewind', async ({
  page,
}, info) => {
  const { report, reminder } = await openChat(page, info, 9);
  await expect(reminder).toHaveCount(0);
  await report(10, 4);
  await expect(reminder).toBeVisible();
  await reminder.getByRole('button', { name: '关闭' }).click();
  await report(11, 5);
  await expect(reminder).toHaveCount(0);
  await report(20, 6);
  await expect(reminder).toBeVisible();
  await report(19, 7);
  await expect(reminder).toHaveCount(0);
});

test('runs local help from a continuation draft without prompting the model', async ({
  page,
}, info) => {
  const { daemon, editor, reminder } = await openChat(page, info);
  await reminder.getByRole('button', { name: '新建会话' }).click();
  await expect(
    page.getByRole('button', { name: `移除 ${title}` }),
  ).toBeVisible();
  await editor.fill('/help');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect(
    page.locator('[data-web-shell-portal-root] [role="dialog"]'),
  ).toBeVisible();
  expect(daemon.promptRequests()).toHaveLength(0);
});

for (const mode of ['typed', 'pasted']) {
  test(`runs a ${mode} shell command without the continuation reference`, async ({
    page,
  }, info) => {
    const { daemon, editor, reminder } = await openChat(page, info);
    await reminder.getByRole('button', { name: '新建会话' }).click();
    await expect(
      page.getByRole('button', { name: `移除 ${title}` }),
    ).toBeVisible();
    if (mode === 'typed') {
      await editor.fill('');
      await editor.focus();
      await page.keyboard.type('!');
      await page.keyboard.type('echo hi');
    } else {
      await editor.fill('!echo hi');
    }
    const shellRequest = page.waitForRequest(
      (request) =>
        request.method() === 'POST' && request.url().endsWith('/shell'),
    );
    await page.locator('[data-web-shell-composer-submit]').click();
    expect((await shellRequest).postDataJSON()).toMatchObject({
      command: 'echo hi',
    });
    expect(daemon.promptRequests()).toHaveLength(0);
  });
}

test('long session continuation keeps authored text and the regular new chat draft', async ({
  page,
}, info) => {
  const regularKey =
    'qwen-web-shell-pending-task-draft:' + encodeURIComponent(cwd);
  await page.addInitScript(
    (key) => localStorage.setItem(key, 'another task'),
    regularKey,
  );
  const { editor, reminder, daemon } = await openChat(page, info);
  await editor.fill('只验证缓存命中率');
  await reminder.getByRole('button', { name: '新建会话' }).click();
  await expect(page).toHaveURL((url) => url.pathname === '/');
  await expect(editor).toHaveText('只验证缓存命中率');
  await page.getByRole('button', { name: `移除 ${title}` }).click();
  await expect(editor).toHaveText('只验证缓存命中率');
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), regularKey))
    .toBe('another task');
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('long session continuation leaves the draft editable if the reference disappears', async ({
  page,
}, info) => {
  const { editor, reminder, daemon } = await openChat(page, info);
  await page.route('**/turn-index*', (route) =>
    route.fulfill({ status: 404, json: { error: 'session_not_found' } }),
  );
  await reminder.getByRole('button', { name: '新建会话' }).click();
  await expect(editor).toHaveText(prompt);
  await editor.press('Enter');
  await expect(
    page
      .getByText('暂时无法读取原会话，请重试或移除引用。', { exact: false })
      .first(),
  ).toBeVisible();
  await expect(editor).toHaveText(prompt);
  expect(daemon.promptRequests()).toHaveLength(0);
  await editor.fill('只验证缓存命中率');
  await page.getByRole('button', { name: `移除 ${title}` }).click();
  await expect(editor).toHaveText('只验证缓存命中率');
});

test('long session continuation acknowledges a submitted follow-up across reload', async ({
  page,
}, info) => {
  const { daemon, editor, reminder, report } = await openChat(page, info);
  await expect(reminder).toBeVisible();
  await editor.fill('先留在这里继续');
  const submitted = page.waitForResponse((response) =>
    response.url().endsWith('/prompt'),
  );
  await editor.press('Enter');
  const { promptId } = (await (await submitted).json()) as { promptId: string };
  await expect(reminder).toHaveCount(0);
  await daemon.sendEvent(turnCompleteEvent(promptId, { id: 4, sessionId }));
  await expect(editor.locator('.cm-placeholder')).toBeVisible();
  await page.reload();
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 3 }));
  await expect(editor).toBeVisible();
  await report(11, 5);
  await expect(reminder).toHaveCount(0);
  await report(20, 6);
  await expect(reminder).toBeVisible();
});
