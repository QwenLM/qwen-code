import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const mode of ['light', 'dark', 'care']) {
  test(`assistant code header and copy target in ${mode} mode @smoke`, async ({
    page,
    baseURL,
  }) => {
    const theme = mode === 'care' ? 'light' : mode;
    if (mode === 'care') {
      await page.addInitScript(() => {
        localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
      });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent('Example', { id: 1 }),
        assistantTextEvent(
          '~~~ts\nconst n = 1;\n~~~\n\n~~~mermaid\ngraph TD\nA-->B\n~~~',
          { id: 2 },
        ),
        turnCompleteEvent('code-example', { id: 3 }),
      ],
    });
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await page.goto(`/session/${scenario.sessionId}?lang=en&theme=${theme}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: scenario.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    const block = page.locator('[data-selection-code-language="typescript"]');
    const header = block.locator(':scope > [data-selection-copy-ignore]');
    await expect(header).toContainText(/ts/i);
    if (mode === 'care') {
      await expect(page.locator('[data-web-shell-root]')).toHaveAttribute(
        'data-web-shell-care-mode',
        'true',
      );
      await expect(block).not.toHaveCSS('border-top-color', /\/ 0\.4\)$/);
    } else {
      await expect(block).toHaveCSS(
        'border-top-color',
        mode === 'light' ? /\/ 0\.4\)$/ : 'oklch(1 0 0 / 0.1)',
      );
    }
    const padding = mode === 'light' ? '2px' : '4px';
    await expect(header).toHaveCSS('padding-top', padding);
    await expect(header).toHaveCSS('padding-bottom', padding);
    await expect(header).toHaveCSS(
      'min-height',
      mode === 'light' ? '24px' : '32px',
    );
    const height = await header.evaluate(
      (el) => el.getBoundingClientRect().height,
    );
    if (mode === 'light') {
      expect(height).toBeLessThan(32);
    } else {
      expect(height).toBeGreaterThanOrEqual(32);
    }
    const copy = header.getByRole('button', { name: /copy/i });
    await expect(copy).toBeVisible();
    const box = await copy.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(20);
    expect(box!.height).toBeGreaterThanOrEqual(20);
    await expect(
      page
        .locator(
          '[data-selection-code-language="mermaid"] > [data-selection-copy-ignore]',
        )
        .first(),
    ).toHaveCSS('min-height', '32px');
    await page.setViewportSize({ width: 320, height: 844 });
    await expect(block).toHaveCSS('width', '296px');
    const list = page.locator('[data-web-shell-message-list]');
    await expect
      .poll(() => list.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1);
  });
}

test('warms Shiki within the transcript scroll margin, not for the entire replay @smoke', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 650, height: 620 });
  const blockCount = 40;
  const markdown = Array.from({ length: blockCount }, (_, i) =>
    [
      '~~~ts',
      ...Array.from(
        { length: 18 },
        (_, line) => `const example_${i}_${line} = ${line};`,
      ),
      '~~~',
    ].join('\n'),
  ).join('\n\n');
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show 40 examples', { id: 1 }),
      assistantTextEvent(markdown, { id: 2 }),
      turnCompleteEvent('highlight-replay', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  const list = page.locator('[data-web-shell-message-list]');
  const blocks = list.locator('[data-selection-code-language="typescript"]');
  await expect(blocks).toHaveCount(blockCount);
  await expect(list.locator('.shiki').first()).toBeVisible();
  const target = blocks.nth(17);
  await expect(target.locator('.shiki')).toHaveCount(0);
  const initial = await list.locator('.shiki').count();
  expect(initial).toBeLessThan(blockCount / 2);
  await target.evaluate((element) => {
    const root = element.closest('[data-web-shell-message-list]')!;
    root.scrollTop +=
      element.getBoundingClientRect().top -
      root.getBoundingClientRect().bottom -
      100;
  });
  await expect(target.locator('.shiki')).toHaveCount(1);
  const gap = await target.evaluate((element) => {
    const root = element.closest('[data-web-shell-message-list]')!;
    return (
      element.getBoundingClientRect().top - root.getBoundingClientRect().bottom
    );
  });
  expect(gap).toBeGreaterThan(0);
  expect(gap).toBeLessThan(200);
  info.annotations.push({
    type: 'initial highlighted code blocks',
    description: String(initial),
  });
});
