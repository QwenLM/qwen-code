import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// The collapsed live row must keep the command core readable at the largest
// font scale on a narrow viewport. Declaration-level CSS pins cannot catch a
// cell whose computed width ends up 0, so this measures the real bundle.
const DESCRIPTION = 'Ожидание завершения синхронизации';

const scenario = () =>
  createWebShellDaemonScenario({
    events: [
      {
        v: 1 as const,
        type: 'session_update' as const,
        id: 1,
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'c1',
            toolName: 'run_shell_command',
            title: DESCRIPTION,
            kind: 'execute',
            status: 'in_progress',
            startTime: Date.now() - 1000,
            rawInput: { command: 'sleep 3600', description: DESCRIPTION },
          },
        },
      },
      { ...replayCompleteEvent({ sessionId: 'test-session' }), id: 2 },
    ],
  });

async function measureRow(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const row = document.querySelector(
      'button[class*="chatSummary"] [class*="row"]',
    );
    const box = (sel: string) => {
      const el = row?.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { width: r.width, left: r.left, right: r.right, top: r.top };
    };
    const summary = document.querySelector('button[class*="chatSummary"]');
    return {
      fontSize: summary ? parseFloat(getComputedStyle(summary).fontSize) : 0,
      height: row?.getBoundingClientRect().height ?? 0,
      lineHeight: row ? parseFloat(getComputedStyle(row).lineHeight) : 0,
      command: box('code[class*="command"]'),
      metric: box('[class*="metric"]'),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

test('live command row keeps the command readable at xxlarge on a 390px viewport', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('qwen-code-web-shell-font-scale', 'xxlarge');
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const daemon = await installMockDaemon(page, scenario());
  await page.goto('/session/test-session?language=ru&theme=light');
  await daemon.sse.waitForConnection('test-session');
  await expect(
    page.locator('button[class*="chatSummary"]').first(),
  ).toBeVisible({
    timeout: 30000,
  });
  await expect
    .poll(async () => (await measureRow(page)).fontSize)
    .toBeGreaterThan(18);

  const m = await measureRow(page);
  expect(m.command).not.toBeNull();
  // The reported regression collapsed both text cells to 0px.
  expect(m.command!.width).toBeGreaterThan(60);
  expect(m.overflow).toBeLessThanOrEqual(0);
  // Either the clock shares the line without overlapping the command, or it
  // wrapped below it — never paint over it.
  const sameLine = Math.abs(m.command!.top - m.metric!.top) < 2;
  if (sameLine) {
    expect(m.command!.right).toBeLessThanOrEqual(m.metric!.left + 0.5);
  } else {
    expect(m.metric!.top).toBeGreaterThan(m.command!.top);
  }
});

test('live command row stays a single line at the default scale on a 390px viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const daemon = await installMockDaemon(page, scenario());
  await page.goto('/session/test-session?language=ru&theme=light');
  await daemon.sse.waitForConnection('test-session');
  await expect(
    page.locator('button[class*="chatSummary"]').first(),
  ).toBeVisible({
    timeout: 30000,
  });
  await expect
    .poll(async () => (await measureRow(page)).fontSize)
    .toBeLessThan(16);

  const m = await measureRow(page);
  expect(m.command!.width).toBeGreaterThan(0);
  expect(m.height).toBeLessThan(m.lineHeight * 1.5);
  expect(m.command!.right).toBeLessThanOrEqual(m.metric!.left + 0.5);
  expect(m.overflow).toBeLessThanOrEqual(0);
});
