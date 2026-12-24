import { expect, test } from './utils/test';
import type { DaemonSessionStatsStatus } from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

function statsFor(
  sessionId: string,
  workspaceCwd: string,
  prompt: number,
): DaemonSessionStatsStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd,
    sessionStartTimeMs: 1_000,
    durationMs: 600_000,
    promptCount: 2,
    models: {
      'qwen3.8-max': {
        api: { totalRequests: 35, totalErrors: 0, totalLatencyMs: 300_000 },
        tokens: {
          prompt,
          candidates: 120_000,
          total: prompt + 120_000,
          cached: Math.round(prompt * 0.92),
          thoughts: 40_000,
        },
        generation: {
          timedRequests: 35,
          totalTtftMs: 42_000,
          totalGenerationDurationMs: 4_000_000,
          totalThroughputOutputTokens: 120_000,
          totalTimedGenerationDurationMs: 4_000_000,
          totalOutputSpeedTokens: 120_000,
          totalOutputSpeedDurationMs: 4_615_000,
        },
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  };
}

for (const { width, language, theme } of [
  { width: 1200, language: 'zh-CN', theme: 'dark' },
  { width: 1200, language: 'en', theme: 'light' },
  { width: 375, language: 'en', theme: 'light' },
  { width: 390, language: 'zh-CN', theme: 'light' },
  { width: 430, language: 'zh-CN', theme: 'dark' },
]) {
  test(`composer usage reading ${width}px ${language} ${theme} @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript(
      ({ language, theme }) => {
        localStorage.setItem('qwen-code-web-shell-language', language);
        localStorage.setItem('qwen-code-web-shell-theme', theme);
      },
      { language, theme },
    );
    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent('Summarize the repository layout.', { id: 1 }),
        assistantTextEvent('The repository has core, cli and web-shell.', {
          id: 2,
        }),
        turnCompleteEvent('usage-1', { id: 3 }),
      ],
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    let stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 4_080_000);
    let reads = 0;
    await page.route('**/session/*/stats', (route) => {
      reads++;
      return route.fulfill({ json: stats });
    });
    await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: 3,
      }),
    );

    const zh = language === 'zh-CN';
    const bar = page.locator('[data-web-shell-composer-usage]');
    // 120,000 tok over 4,615 s; 92% of 4.08M input tokens cached.
    await expect(bar).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(
        `composer-usage-${width}-${language}-${theme}.png`,
      ),
    });
    const box = await bar.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    const button = bar.getByRole('button');
    const primary = zh ? '2 轮 · 累计 4.2M tok' : '2 turns · 4.2M tok total';
    const cache = zh ? '缓存 92%' : '92% cached';
    const visible = width > 430 ? `${primary} · ${cache}` : primary;
    await expect(button).toHaveText(`${visible} · 26 tok/s`, {
      useInnerText: true,
    });
    await expect(button).toHaveAccessibleName(/92%/);
    expect(
      await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await bar.evaluate((el) => (el.style.width = '220px'));
    await expect(button).toHaveText(primary, { useInnerText: true });
    expect(
      await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await bar.evaluate((el) => el.style.removeProperty('width'));

    // A usage update from a model response reads the stats again.
    stats = {
      ...statsFor(scenario.sessionId, scenario.workspaceCwd, 987_530_000),
      promptCount: 123456,
    };
    const before = reads;
    await daemon.sendEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' Done.' },
          _meta: { usage: { inputTokens: 52_000, outputTokens: 900 } },
        },
      },
    });
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(bar).toContainText('987.65M tok');
    for (const [size, font] of [
      [220, 12],
      [330, 18],
    ]) {
      await bar.evaluate(
        (el, [w, f]) => {
          el.style.width = `${w}px`;
          el.style.fontSize = `${f}px`;
        },
        [size, font],
      );
      await expect(button).toHaveText(
        zh
          ? '123456 轮 · 累计 987.65M tok'
          : '123456 turns · 987.65M tok total',
        { useInnerText: true },
      );
      expect(
        await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    }
    for (const [size, font] of [
      [200, 12],
      [320, 18],
    ]) {
      await bar.evaluate(
        (el, [w, f]) => {
          el.style.width = `${w}px`;
          el.style.fontSize = `${f}px`;
        },
        [size, font],
      );
      await expect(button).toHaveText('#123456 · 987.65M tok', {
        useInnerText: true,
      });
      expect(
        await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    }
    await bar.evaluate((el) => {
      el.style.width = '200px';
    });
    await expect(button).toHaveText('#123456 · 987.65M', {
      useInnerText: true,
    });
    await expect(button).toHaveAccessibleName(/123456.*987\.65M/);
    expect(
      await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await bar.evaluate((el) => {
      el.style.width = '240px';
    });
    await expect(button).toHaveText('#123456 · 987.65M tok', {
      useInnerText: true,
    });
    expect(
      await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await bar.evaluate((el) => {
      el.style.width = '130px';
      el.style.fontSize = '12px';
    });
    await expect(button).toHaveText('#123456 · 987.65M', {
      useInnerText: true,
    });
    expect(
      await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await bar.evaluate((el) => el.removeAttribute('style'));
    await button.click();
    const panel = page.getByTestId('token-usage-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(zh ? '123456 轮' : '123456 turns');
  });
}

for (const language of ['ru', 'ar']) {
  test(`composer usage locale boundary fits ${language} @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.addInitScript((language) => {
      localStorage.setItem('qwen-code-web-shell-language', language);
      localStorage.setItem('qwen-code-web-shell-theme', 'light');
    }, language);
    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent('Summarize the repository layout.', { id: 1 }),
        assistantTextEvent('The repository has core, cli and web-shell.', {
          id: 2,
        }),
        turnCompleteEvent('usage-locale', { id: 3 }),
      ],
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    const stats = {
      ...statsFor(scenario.sessionId, scenario.workspaceCwd, 987_530_000),
      promptCount: 123456,
    };
    if (language === 'ar') {
      const model = stats.models['qwen3.8-max'];
      model.tokens.cached = Math.round(model.tokens.prompt * 0.9999);
      model.generation!.totalOutputSpeedTokens =
        model.generation!.totalOutputSpeedDurationMs;
    }
    await page.route('**/session/*/stats', (route) =>
      route.fulfill({ json: stats }),
    );
    await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: 3,
      }),
    );
    const bar = page.locator('[data-web-shell-composer-usage]');
    await expect(bar).toBeVisible();
    const button = bar.getByRole('button');
    for (const [width, font, compact] of [
      [330, 18, false],
      [310, 18, true],
      [230, 12, false],
      [200, 12, true],
    ] as const) {
      await bar.evaluate(
        (el, [w, f]) => {
          el.style.width = `${w}px`;
          el.style.fontSize = `${f}px`;
        },
        [width, font],
      );
      expect((await button.innerText()).startsWith('#')).toBe(compact);
      expect(
        await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    }
    if (language === 'ar') {
      await bar.evaluate((el) => {
        el.style.width = '432px';
        el.style.fontSize = '12px';
      });
      expect(await button.innerText()).not.toContain('%');
      expect(
        await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await bar.evaluate((el) => {
        el.style.width = '480px';
      });
      expect(await button.innerText()).toContain('%');
      expect(
        await button.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    }
  });
}

test('composer usage reading stays hidden and silent when stats fail @smoke', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date('2026-11-10T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-10T01:00:00Z'));
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Hello', { id: 1 }),
      assistantTextEvent('Hi.', { id: 2 }),
      turnCompleteEvent('usage-fail', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const failedStats = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/session/${scenario.sessionId}/stats`) &&
      response.status() === 500,
  );
  await page.route('**/session/*/stats', (route) => {
    return route.fulfill({ status: 500, json: { error: 'boom' } });
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 3 }),
  );
  await expect(page.getByText('Hi.', { exact: true })).toBeVisible();
  await (await failedStats).finished();
  // Let the rejection render without reaching the toast's 5 s dismissal.
  await page.clock.runFor(1_000);
  expect(await page.locator('[data-web-shell-composer-usage]').count()).toBe(0);
  expect(await page.getByText(/Load stats failed/).count()).toBe(0);
});

test('composer usage follows background work and refreshes when it settles @smoke', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date('2026-11-10T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-10T01:00:00Z'));
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
      ],
      sessionLiveStatePollIntervalMs: 1_000,
    },
    events: [
      userTextEvent('Continue investigating in the background.', { id: 1 }),
      assistantTextEvent('The background agent is still working.', { id: 2 }),
      turnCompleteEvent('usage-background', { id: 3 }),
    ],
  });
  let backgroundRunning = true;
  scenario.sessions[0] = {
    ...scenario.sessions[0],
    hasActivePrompt: false,
    hasRunningBackgroundTasks: true,
    activeWorkState: 'active',
  };
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route(
    /\/workspaces\/.*\/sessions\/live-state(?:\?.*)?$/,
    (route) =>
      route.fulfill({
        json: {
          v: 1,
          catalogVersion: scenario.sessionCatalogVersion,
          sessions: [
            {
              sessionId: scenario.sessionId,
              clientCount: 1,
              hasActivePrompt: false,
              hasRunningBackgroundTasks: backgroundRunning,
              activeWorkState: backgroundRunning ? 'active' : 'idle',
              isWaitingForPermission: false,
              isWaitingForUserQuestion: false,
            },
          ],
        },
      }),
  );
  let stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 4_080_000);
  let reads = 0;
  await page.route('**/session/*/stats', (route) => {
    reads++;
    return route.fulfill({ json: stats });
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 3 }),
  );
  const bar = page.locator('[data-web-shell-composer-usage]');
  const backgroundMarker = page.locator(
    '[data-web-shell-session-background-running]',
  );
  await expect(backgroundMarker).toBeVisible();
  await expect(bar).toContainText('4.2M tok');
  await page.clock.runFor(1_000);

  stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 8_000_000);
  const beforeChildUsage = reads;
  await daemon.sendEvent({
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          parentToolCallId: 'background-agent',
          usage: { inputTokens: 52_000, outputTokens: 900 },
        },
      },
    },
  });
  await page.clock.runFor(1_000);
  expect(reads).toBe(beforeChildUsage);
  await expect(bar).toContainText('4.2M tok');
  await page.clock.runFor(5_000);
  await expect(bar).toContainText('8.12M tok');

  stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 9_000_000);
  backgroundRunning = false;
  await page.clock.runFor(1_000);
  await expect(backgroundMarker).toHaveCount(0);
  await page.clock.runFor(1_000);
  await expect(bar).toContainText('9.12M tok');
  const settledReads = reads;
  await page.clock.runFor(6_000);
  expect(reads).toBe(settledReads);
});

test('composer usage waits for a historical session to finish loading @smoke', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date('2026-11-10T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-10T01:00:00Z'));
  const replayFor = (label: string, id: number, sessionId?: string) => [
    userTextEvent(`${label} question`, { id, sessionId }),
    {
      ...assistantTextEvent(`${label} answer`, { id: id + 1, sessionId }),
      data: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${label} answer` },
          _meta: { usage: { inputTokens: 100, outputTokens: 20 } },
        },
      },
    },
    turnCompleteEvent(`${label}-turn`, { id: id + 2, sessionId }),
  ];
  const scenario = createWebShellDaemonScenario({ events: replayFor('A', 1) });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let ready = false;
  let loadStarted = false;
  let releaseLoad!: () => void;
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  const reads: boolean[] = [];
  await page.route('**/session/*/stats', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    if (id === 'previous-session') {
      reads.push(ready);
      if (!ready) {
        return route.fulfill({
          status: 404,
          json: { code: 'session_not_found', sessionId: id },
        });
      }
    }
    return route.fulfill({
      json: statsFor(
        id,
        scenario.workspaceCwd,
        id === 'previous-session' ? 8_000_000 : 4_080_000,
      ),
    });
  });
  await page.route('**/session/previous-session/load', async (route) => {
    loadStarted = true;
    await loadGate;
    ready = true;
    await route.fulfill({
      json: {
        sessionId: 'previous-session',
        workspaceCwd: scenario.workspaceCwd,
        attached: true,
        clientId: scenario.clientId,
        createdAt: new Date().toISOString(),
        hasActivePrompt: false,
        state: { ...scenario.state, displayName: 'Previous Session' },
        compactedReplay: replayFor('B', 101, 'previous-session'),
        liveJournal: [],
        lastEventId: 103,
      },
    });
  });

  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 3 }),
  );
  const bar = page.locator('[data-web-shell-composer-usage]');
  await expect(bar).toContainText('4.2M tok');
  await page
    .locator('[data-sidebar-shell]')
    .getByText('Previous Session', { exact: true })
    .click();
  await expect.poll(() => loadStarted).toBe(true);
  await page.clock.runFor(1_500);
  const readsWhileLoading = [...reads];
  releaseLoad();
  await daemon.sse.waitForConnection('previous-session');
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: 'previous-session', replayedCount: 3 }),
  );
  await expect(page.getByText('B answer', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/session\/previous-session/);
  await page.clock.runFor(1_000);
  await expect(bar).toContainText('8.12M tok');
  expect(readsWhileLoading).toEqual([]);
  expect(reads.every(Boolean)).toBe(true);
});

test('scopes composer and usage-panel hero speed to the active model recent main requests', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const scenario = createWebShellDaemonScenario({
    currentModel: 'deepseek-flash',
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const base = Date.UTC(2026, 11, 14, 10, 0);
  const multiModelStats: DaemonSessionStatsStatus = {
    v: 1,
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
    sessionStartTimeMs: base,
    durationMs: 600_000,
    promptCount: 12,
    models: {
      'qwen4-max': {
        api: { totalRequests: 120, totalErrors: 0, totalLatencyMs: 600_000 },
        tokens: {
          prompt: 3_000_000,
          candidates: 60_000,
          total: 3_060_000,
          cached: 2_700_000,
          thoughts: 0,
        },
        generation: {
          timedRequests: 120,
          totalTtftMs: 600_000,
          totalGenerationDurationMs: 600_000,
          totalThroughputOutputTokens: 60_000,
          totalTimedGenerationDurationMs: 600_000,
          totalOutputSpeedTokens: 60_000,
          totalOutputSpeedDurationMs: 1_200_000, // 50 tok/s lifetime
        },
        timingSamples: [
          {
            at: base + 1_000,
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 100,
          },
          {
            // Strictly newer than the active model, so dropping currentModel
            // scoping would fall back to this 50 tok/s bucket.
            at: base + 9_000,
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 100,
          },
        ],
      },
      'deepseek-flash': {
        api: { totalRequests: 4, totalErrors: 0, totalLatencyMs: 30_000 },
        tokens: {
          prompt: 200_000,
          candidates: 1_000,
          total: 201_000,
          cached: 160_000,
          thoughts: 0,
        },
        generation: {
          timedRequests: 4,
          totalTtftMs: 21_500,
          totalGenerationDurationMs: 6_500,
          totalThroughputOutputTokens: 650,
          totalTimedGenerationDurationMs: 6_500,
          totalOutputSpeedTokens: 650,
          totalOutputSpeedDurationMs: 28_000,
        },
        timingSamples: [
          {
            at: base + 5_000,
            ttftMs: 400,
            generationMs: 600,
            outputTokens: 200,
          },
          {
            at: base + 6_000,
            ttftMs: 400,
            generationMs: 600,
            outputTokens: 200,
          },
          {
            at: base + 7_000,
            ttftMs: 400,
            generationMs: 600,
            outputTokens: 200,
          },
          {
            at: base + 8_000,
            ttftMs: 20_300,
            generationMs: 4_700,
            outputTokens: 50,
            source: 'managed-auto-memory-extractor',
          },
        ],
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  };
  await page.route('**/session/*/stats', (route) =>
    route.fulfill({ json: multiModelStats }),
  );
  await page.goto(`/session/${scenario.sessionId}?language=zh-CN`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 0 }),
  );

  const bar = page.locator('[data-web-shell-composer-usage]');
  await expect(bar).toContainText('200 tok/s');
  const barButton = bar.getByRole('button');
  await expect(barButton).toHaveAttribute(
    'title',
    /deepseek-flash · 最近 3 次主对话有效速度（含首 token）：200 tok\/s · 纯生成 333 tok\/s · 会话均值 49 tok\/s/,
  );

  await barButton.click();
  const hero = page.getByTestId('token-usage-hero');
  await expect(hero).toContainText('200 tok/s');
  const speedCard = hero.locator(':scope > div', { hasText: '输出速度' });
  await expect(speedCard).toHaveAttribute(
    'title',
    /deepseek-flash · 最近 3 次主对话有效速度（含首 token）：200 tok\/s/,
  );
});
