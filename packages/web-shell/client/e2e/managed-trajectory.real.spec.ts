import { expect, test } from '@playwright/test';

// Real-environment leg: the page's provider talks to a local contract-faithful
// HTTP/SSE server (node client/e2e/utils/real-managed-server.mjs, port 5194)
// over the real network stack — no Playwright route mocks. Local-only; CI
// skips it. Start the server before running this spec.
test.skip(!!process.env.CI, 'local real-server rig, not available in CI');

// Without a running rig the three cases cannot pass; skip instead of failing
// a developer run that did not start the server (R1-11).
test.beforeAll(async () => {
  try {
    const res = await fetch('http://127.0.0.1:5194/__control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reset' }),
    });
    if (!res.ok) test.skip(true, 'rig server not reachable on 5194');
  } catch {
    test.skip(true, 'rig server not reachable on 5194');
  }
});

const API = 'http://127.0.0.1:5194';
// The dev-server CSP whitelists cross-origin connect-src through the daemon
// query parameter; the rig server rides that designed mechanism.
const PAGE = `/e2e/fixtures/managed-trajectory-real.html?api=${encodeURIComponent(API)}&daemon=${encodeURIComponent(API)}`;

async function control(body: Record<string, unknown>) {
  const res = await fetch(`${API}/__control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

test('real SSE live follow, settlement refresh, and foreign-session isolation', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(PAGE);
  const panel = page.getByTestId('trajectory-panel');
  await expect(panel).toContainText('Read note.txt and tell me what it says.');
  await expect(panel).toContainText('3.0s');
  await expect(panel).toContainText('Read spec.md');
  await expect(panel).toContainText('777ms');
  await expect(panel).toContainText('Open draft.md');
  await expect(panel).not.toContainText('0 requests');

  // Live running tool arrives over the real SSE stream.
  const executions = panel.getByTestId('trajectory-executions');
  await expect(executions).toContainText('glob', { timeout: 8000 });

  // Turn settlement triggers the bounded activity read + in-place refresh:
  // the settled tool row materializes with its measured duration.
  await expect(panel).toContainText('Glob files', { timeout: 12000 });
  await expect(panel).toContainText('1.5s');

  // The foreign-session frame pushed at +6s must never render.
  await page.waitForTimeout(2500);
  await expect(panel).not.toContainText('leaktool');
  expect(errors).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath('real-live-settled.png'),
  });
});

test('real stream_gap reloads retracted history and re-subscribes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(PAGE);
  const panel = page.getByTestId('trajectory-panel');
  await expect(panel).toContainText('The note says hello.');
  const before = (await control({ action: 'stats' })).connections;
  await control({ action: 'retract' });
  await control({
    action: 'push',
    frame: {
      schemaVersion: 1,
      projectionVersion: 1,
      sequence: 11,
      eventId: 'ev-11',
      sessionId: 's1',
      turnId: 't1',
      type: 'stream.reconciled',
      createdAt: 1789877511051 + 10000,
      data: {},
      terminal: false,
    },
  });
  // The view reloads the transcript (corrected item) and re-subscribes.
  await expect(panel).toContainText('The note says hello world.', {
    timeout: 15000,
  });
  await expect
    .poll(async () => (await control({ action: 'stats' })).connections, {
      timeout: 15000,
    })
    .toBeGreaterThan(before);
});

test('real 409 projection change surfaces the expired window and recovers', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(PAGE);
  const panel = page.getByTestId('trajectory-panel');
  await expect(panel).toContainText('3.0s');
  await control({ action: 'expire' });
  // Force a window re-read through the panel refresh affordance.
  await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(panel).toContainText('This history snapshot is unavailable', {
    timeout: 10000,
  });
  await control({ action: 'unexpire' });
  await panel
    .getByRole('button', { name: /Return to latest|Refresh/ })
    .first()
    .click();
  await expect(panel).toContainText('3.0s', { timeout: 10000 });
});
