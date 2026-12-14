import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const fixture = `# Readability heading one

## Readability heading two

### Readability heading three

Body copy with \`inline code\` stays comfortable to read at every preset.

\`\`\`ts
const answer = 42;
\`\`\`
`;

const INCREASE = '[data-web-shell-font-scale-increase]';
const DECREASE = '[data-web-shell-font-scale-decrease]';
const VALUE = '[data-web-shell-font-scale-value]';

async function openShell(
  page: Page,
  testInfo: TestInfo,
  options: { stored?: string; rootFontSize?: string } = {},
) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1365, height: 1000 });
  if (options.stored ?? options.rootFontSize) {
    await page.addInitScript(
      ([stored, rootFontSize]) => {
        if (stored) {
          window.localStorage.setItem('qwen-code-web-shell-font-scale', stored);
        }
        if (rootFontSize) {
          document.documentElement.style.fontSize = rootFontSize;
        }
      },
      [options.stored ?? '', options.rootFontSize ?? ''] as const,
    );
  }
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Make the conversation easier to read.', { id: 1 }),
      assistantTextEvent(fixture, { id: 2 }),
      turnCompleteEvent('prompt-font-scale', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=light&lang=en`,
  );
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(
    page.getByRole('heading', { name: 'Readability heading one' }),
  ).toBeVisible();
  return { daemon, scenario, errors };
}

/** Computed typography readings straight from the rendered DOM. */
async function readTypography(page: Page) {
  return page.evaluate(() => {
    const px = (el: Element | null) =>
      el ? Number.parseFloat(getComputedStyle(el).fontSize) : null;
    const lh = (el: Element | null) =>
      el ? Number.parseFloat(getComputedStyle(el).lineHeight) : null;
    const heading = (level: number) =>
      document.querySelector(`[data-web-shell-root] h${level}`);
    const body = Array.from(
      document.querySelectorAll('[data-web-shell-root] p'),
    ).find((p) => p.textContent?.includes('Body copy with'));
    const root = document.querySelector('[data-web-shell-root]');
    const portal = document.querySelector('[data-web-shell-portal-root]');
    const title = document.querySelector('[data-web-shell-session-title]');
    const composer = document.querySelector('[data-composer] .cm-content');
    const clipped = Array.from(
      document.querySelectorAll('[data-web-shell-session-title]'),
    ).filter((el) => el.scrollHeight - el.clientHeight > 1).length;
    return {
      htmlFontSize: Number.parseFloat(
        getComputedStyle(document.documentElement).fontSize,
      ),
      rootZoom: root ? getComputedStyle(root).zoom : null,
      rootAttr: root?.getAttribute('data-web-shell-font-scale') ?? null,
      portalAttr: portal?.getAttribute('data-web-shell-font-scale') ?? null,
      rootBaseVar: root
        ? getComputedStyle(root)
            .getPropertyValue('--web-shell-text-base')
            .trim()
        : null,
      h1: px(heading(1)),
      h2: px(heading(2)),
      h3: px(heading(3)),
      body: px(body ?? null),
      bodyLeading: lh(body ?? null),
      inlineCode: px(body?.querySelector('code') ?? null),
      composer: px(composer),
      sessionTitle: px(title),
      clippedTitles: clipped,
    };
  });
}

test('standard preset keeps the reading baseline and restores heading hierarchy', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo);
  const m = await readTypography(page);

  expect(m.htmlFontSize).toBe(16);
  expect(m.rootZoom).toBe('1');
  expect(m.rootAttr).toBe('standard');
  expect(m.portalAttr).toBe('standard');
  expect(m.body).toBeCloseTo(14, 1);
  expect(m.composer).toBeCloseTo(14, 1);
  // The hierarchy is the point of the slice: h1 > h2 > h3 > body.
  expect(m.h1!).toBeGreaterThan(m.h2!);
  expect(m.h2!).toBeGreaterThan(m.h3!);
  expect(m.h3!).toBeGreaterThan(m.body!);
  expect(m.clippedTitles).toBe(0);
  await expect(page.locator(VALUE).first()).toHaveText('100%');
  await expect(page.locator(DECREASE).first()).toBeDisabled();
  expect(errors).toEqual([]);
});

test('quick switcher scales every core surface without touching the host root', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo);
  const base = await readTypography(page);

  await page.locator(INCREASE).first().click();
  await expect(page.locator(VALUE).first()).toHaveText('115%');
  await page.locator(INCREASE).first().click();
  await expect(page.locator(VALUE).first()).toHaveText('130%');
  const large = await readTypography(page);

  expect(large.rootAttr).toBe('xlarge');
  expect(large.portalAttr).toBe('xlarge');
  expect(large.body).toBeCloseTo(18.2, 1);
  expect(large.composer).toBeCloseTo(18.2, 1);
  expect(large.sessionTitle).toBeCloseTo(17.1, 1);
  expect(large.bodyLeading! / large.body!).toBeGreaterThan(
    base.bodyLeading! / base.body!,
  );

  await page.locator(INCREASE).first().click();
  await expect(page.locator(VALUE).first()).toHaveText('150%');
  const largest = await readTypography(page);

  expect(largest.rootAttr).toBe('xxlarge');
  expect(largest.body).toBeCloseTo(21, 1);
  expect(largest.h1!).toBeGreaterThan(largest.body!);
  expect(largest.clippedTitles).toBe(0);
  // Hard constraints: the host document is never resized and zoom is never used.
  expect(largest.htmlFontSize).toBe(16);
  expect(largest.rootZoom).toBe('1');
  await expect(page.locator(INCREASE).first()).toBeDisabled();

  await page.locator(DECREASE).first().click();
  await expect(page.locator(VALUE).first()).toHaveText('130%');
  expect(errors).toEqual([]);
});

test('system preset follows a live browser root font-size change', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo, { stored: 'system' });
  await expect(page.locator(VALUE).first()).toHaveText('100%');

  // A browser default-font-size change resizes the hidden 1rem probe; no
  // resize/focus event is involved, so only the observer can catch this.
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '20px';
  });
  await expect(page.locator(VALUE).first()).toHaveText('125%');
  const m = await readTypography(page);
  expect(m.rootAttr).toBe('system');
  expect(m.body).toBeCloseTo(17.5, 1);

  // Clamped at the top of the supported range.
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '40px';
  });
  await expect(page.locator(VALUE).first()).toHaveText('160%');
  expect(errors).toEqual([]);
});

test('settings row previews the preset live and stays in sync with the sidebar', async ({
  page,
}, testInfo) => {
  const { errors } = await openShell(page, testInfo);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const search = page.getByRole('searchbox').first();
  await search.fill('font size');
  const preview = page.locator('[data-web-shell-font-scale-preview]');
  await expect(preview).toBeVisible();
  await expect(
    page.locator('[data-web-shell-font-scale-preview-percent]'),
  ).toHaveText('100%');

  await page.locator('[data-web-shell-font-scale-option="xxlarge"]').click();
  await expect(
    page.locator('[data-web-shell-font-scale-preview-percent]'),
  ).toHaveText('150%');

  const previewBody = page.locator('[data-web-shell-font-scale-preview-body]');
  await expect
    .poll(async () =>
      previewBody.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).fontSize),
      ),
    )
    .toBeCloseTo(21, 1);

  // Settings replaces the session sidebar with the rail, so leave the panel
  // before checking that the sidebar switcher picked up the same preference.
  await page.getByRole('button', { name: 'back', exact: true }).click();
  await expect(page.locator(VALUE).first()).toHaveText('150%');
  const m = await readTypography(page);
  expect(m.rootAttr).toBe('xxlarge');
  expect(m.body).toBeCloseTo(21, 1);
  expect(errors).toEqual([]);
});
