import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// The collapsed live row renders only derived facts. Terminal output is
// untrusted text whose credential shapes cannot be enumerated, and the
// transport's totalLines counts viewport rows rather than cumulative output,
// so neither output text nor a line count may reach the header.
const sessionUpdateEvent = (update: Record<string, unknown>, id: number) => ({
  v: 1 as const,
  type: 'session_update' as const,
  id,
  data: { update },
});

const frame = (line: string) => ({
  ansiOutput: [[{ text: 'ok' }], [{ text: line }]],
  totalLines: 24,
  totalBytes: line.length + 3,
});

const call = (
  callId: string,
  description: string,
  command: string,
  line: string,
  serverTimestamp: number,
  id: number,
) =>
  sessionUpdateEvent(
    {
      sessionUpdate: 'tool_call',
      toolCallId: callId,
      toolName: 'run_shell_command',
      title: description,
      kind: 'execute',
      status: 'in_progress',
      _meta: { serverTimestamp },
      rawInput: { command, description },
      rawOutput: frame(line),
    },
    id,
  );

test('collapsed live command rows never render terminal output or a line count @smoke', async ({
  page,
}) => {
  const now = Date.now();
  await page.clock.setFixedTime(now);
  const scenario = createWebShellDaemonScenario({
    events: [
      call(
        'c1',
        'Build project',
        'npm run build',
        'Authorization: Bearer supersecret token=abcd',
        now - 9_000,
        1,
      ),
      call(
        'c2',
        'Wait briefly',
        'sleep 30',
        'DB_PASS=supersecretvalue',
        now - 2_000,
        2,
      ),
      { ...replayCompleteEvent({ sessionId: 'test-session' }), id: 3 },
    ],
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  const daemon = await installMockDaemon(page, scenario);
  await page.goto('/session/test-session?language=en&theme=light');
  await daemon.sse.waitForConnection('test-session');
  const summary = page.locator('button[class*="chatSummary"]').first();
  await expect(summary).toBeVisible({ timeout: 30000 });

  const ring = summary.locator('[data-running-ring]');
  await expect(ring).toHaveCSS('animation-duration', '1.15s');
  await expect(ring).not.toHaveCSS('animation-name', 'none');
  await expect(ring).toHaveCSS('width', '14px');
  await expect(ring).toHaveCSS('stroke-width', '1.7px');
  const html = await summary.evaluate((el) => el.outerHTML);
  const text = await summary.innerText();
  const lineCountPattern =
    /\b\d+\s*(?:output\s+)?lines?\b|\blines?\s*[:=]\s*["']?\d+/i;
  expect(text).not.toContain('supersecret');
  expect(html).not.toMatch(/supersecret|token=abcd|DB_PASS/);
  expect(text).not.toMatch(lineCountPattern);
  expect(html).not.toMatch(lineCountPattern);
  // Positive controls: the derived facts are still rendered.
  expect(text).toContain('Build project');
  expect(text).toContain('npm run build');
  expect(text).not.toContain('sleep 30');
  expect(text).toContain('Wait briefly');
  await expect(summary).toHaveAccessibleName(/Waiting.*Wait briefly/);
  const wait = summary.locator('[data-waiting]');
  const reason = wait.getByText('Wait briefly', { exact: true });
  await expect(reason).toBeVisible();
  // The accessible name also passes with a redundant visible prefix.
  expect((await reason.boundingBox())!.x).toBeCloseTo(
    (await wait.boundingBox())!.x,
    0,
  );
  await expect(
    summary.locator('time'),
    'Elapsed times should reflect the server timestamps after replay',
  ).toHaveText(['9s', '2s']);
  expect(text).toContain('0:28 left');
  const track = summary.locator('[data-waiting] [class*="track"]');
  await expect(track).toBeVisible();
  const fraction = await track.evaluate(
    (el) =>
      el.firstElementChild!.getBoundingClientRect().width /
      el.getBoundingClientRect().width,
  );
  expect(fraction).toBeCloseTo(2 / 30, 3);
  // The running-shell chevron carries the live hint and non-zero geometry
  // while collapsed (Playwright visibility requires a non-empty box, catching
  // a dropped base chatChevronRight token).
  const liveChevron = summary.locator('[class*="chatChevronRightLive"]');
  await expect(liveChevron).toHaveCount(1);
  await expect(liveChevron).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    summary.locator('[data-waiting] [class*="track"]'),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
    )
    .toBeLessThanOrEqual(0);

  // Negative control: the same payload does reach the expanded card, so the
  // collapsed assertions above are not passing on a fixture that never
  // delivered any output.
  await page.setViewportSize({ width: 1280, height: 800 });
  await summary.press('Enter');
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  // Expanding the group reveals the per-tool rows; the card body lives one
  // level deeper.
  const firstTool = page.locator('[class*="lineExpandable"]').first();
  await firstTool.click();
  const detailRing = page
    .locator('[class*="shellStatus"] [data-running-ring]')
    .first();
  await expect(detailRing).toHaveCSS('animation-duration', '1.15s');
  await expect(detailRing).not.toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(detailRing).toHaveCSS('animation-name', 'none');
  await expect(
    page.locator('[class*="shellDetails"] > pre').first(),
  ).toContainText('supersecret');
});

test('a restored wait resolves a completed shell outside the transcript window @smoke', async ({
  page,
}) => {
  const now = Date.now();
  const sessionId = 'test-session';
  await page.clock.setFixedTime(now);
  const scenario = createWebShellDaemonScenario({
    sessionId,
    events: [
      call('wait', 'Wait for bg_1a2b3c4d', 'sleep 30', '', now - 5_000, 1),
      { ...replayCompleteEvent({ sessionId }), id: 2 },
    ],
    workflowTasks: [
      {
        kind: 'shell',
        id: 'bg_1a2b3c4d',
        isBackgrounded: true,
        command: 'npm run build',
        label: 'Build',
        description: 'Build',
        cwd: '/workspace',
        status: 'completed',
        startTime: now - 20_000,
        endTime: now - 1_000,
        runtimeMs: 19_000,
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario);
  await page.route(`**/session/${sessionId}/status`, (route) =>
    route.fulfill({
      json: { ...scenario.sessions[0], hasRunningBackgroundTasks: false },
    }),
  );
  await page.goto(`/session/${sessionId}?language=en&theme=light`);
  await daemon.sse.waitForConnection(sessionId);
  const wait = page.locator('button [data-waiting]');
  await expect(wait).toContainText('0:25 left in wait');
  await expect(wait).toContainText('npm run build · Completed');
});
