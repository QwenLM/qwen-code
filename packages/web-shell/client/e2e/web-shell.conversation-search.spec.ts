import { expect, test, type Page } from './utils/test';
import { setupConversationSearch as setup } from './utils/conversationSearchScenario';

const searchButton = (page: Page) =>
  page.getByRole('button', {
    name: /Search & outline|搜索与目录|Search this conversation|搜索当前会话/,
    exact: true,
  });

for (const count of [10, 11]) {
  test(`conversation search defaults to strictly more than ten messages: ${count} @smoke`, async ({
    page,
    baseURL,
  }) => {
    await setup(page, baseURL, { count });
    await expect(
      page.getByText(`Synthetic message ${count - 2}`, { exact: true }),
    ).toBeVisible();
    await expect(searchButton(page)).toHaveCount(count > 10 ? 1 : 0);
  });
}

test('search locates persisted history outside the live window without changing a draft @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { anchors } = await setup(page, baseURL, { history: true });
  const prompt = page.locator('[data-web-shell-composer-editor] .cm-content');
  await prompt.click();
  await page.keyboard.type('Unsaved synthetic draft');
  await searchButton(page).click();
  const dialog = page.locator('[data-conversation-search]');
  const input = dialog.locator('input');
  await expect(input).toBeFocused();
  await input.fill('unique-needle');
  const hit = dialog
    .getByRole('option')
    .filter({ hasText: 'Archived UNIQUE-NEEDLE answer.' });
  await expect(hit).toBeVisible();
  await page.screenshot({ path: '/tmp/qwen-12231-search-history-dialog.png' });
  await hit.click();
  await expect(dialog).toHaveCount(0);
  const historical = page.locator('[data-history-viewport="historical"]');
  await expect(historical).toContainText('Archived UNIQUE-NEEDLE answer.');
  await expect(historical.locator('[class*="flash"]')).toBeVisible();
  await page.screenshot({ path: '/tmp/qwen-12231-search-history-located.png' });
  expect(anchors).toContain('record-2');
  await expect(prompt).toHaveText('Unsaved synthetic draft');
});

for (const { history, longMessage } of [
  { history: false, longMessage: 'assistant' },
  { history: true, longMessage: 'assistant' },
  { history: false, longMessage: 'user' },
] as const) {
  test(`search reveals the match near the end of a long ${history ? 'archived' : 'loaded'} ${longMessage} message`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1440, height: 720 });
    await setup(page, baseURL, {
      count: !history && longMessage === 'assistant' ? 224 : 40,
      history,
      longMessage,
    });
    await searchButton(page).click();
    const dialog = page.locator('[data-conversation-search]');
    await dialog.getByRole('combobox').fill('search-target');
    await dialog.getByRole('option').click();
    await expect(dialog).toHaveCount(0);

    const viewport = page.locator(
      `[data-history-viewport="${history ? 'historical' : 'live'}"]`,
    );
    const match = viewport.getByText(
      'The exact SEARCH-TARGET appears after both tables.',
      { exact: longMessage === 'assistant' },
    );
    if (longMessage === 'assistant') {
      await expect(match).toBeInViewport({ ratio: 1 });
    } else {
      await expect
        .poll(() =>
          match.evaluate((element) => {
            const body = element.closest('[data-web-shell-user-bubble]')!;
            const scroll = body.closest('[data-web-shell-message-list]')!;
            const node = [...element.childNodes].find((child) =>
              child.textContent?.includes('The exact SEARCH-TARGET'),
            )!;
            const offset = node.textContent!.indexOf('SEARCH-TARGET');
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + 'SEARCH-TARGET'.length);
            const rect = range.getBoundingClientRect();
            return (
              rect.top >= scroll.getBoundingClientRect().top &&
              rect.bottom <= scroll.getBoundingClientRect().bottom &&
              rect.bottom <= body.getBoundingClientRect().bottom
            );
          }),
        )
        .toBe(true);
    }
  });
}

for (const theme of ['light', 'dark']) {
  for (const language of ['en', 'zh-CN']) {
    for (const width of [1600, 1440, 390]) {
      test(`conversation search content and layout ${theme} ${language} ${width} @smoke`, async ({
        page,
        baseURL,
      }) => {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await setup(page, baseURL, { theme, language });
        const button = searchButton(page);
        if (width === 390) {
          await expect(button).toBeHidden();
          return;
        }
        const scroll = page.locator('[data-web-shell-message-list]');
        await scroll.hover();
        await page.mouse.wheel(0, -100000);
        const bottom = page.getByRole('button', {
          name: /Scroll to bottom|回到底部/,
          exact: true,
        });
        await expect(bottom).toBeVisible();
        await expect(button).toBeVisible();
        const searchBox = await button.boundingBox();
        const timeline = page.getByRole('navigation', {
          name: /Session timeline|会话时间线/,
        });
        expect(searchBox!.width).toBeLessThanOrEqual(20);
        expect(searchBox!.height).toBe(24);
        if (width >= 1440) {
          await expect(
            timeline.getByRole('button', {
              name: /Search this conversation|搜索当前会话/,
              exact: true,
            }),
          ).toBeVisible();
          const tick = await timeline
            .locator('li button span')
            .first()
            .boundingBox();
          expect(
            Math.abs(
              searchBox!.x + searchBox!.width / 2 - (tick!.x + tick!.width / 2),
            ),
          ).toBeLessThan(1);
        } else {
          await expect(timeline).toBeHidden();
        }
        await page.screenshot({
          path: `/tmp/qwen-12231-entry-${theme}-${language}-${width}.png`,
        });
        await button.click();
        const dialog = page.locator('[data-conversation-search]');
        const input = dialog.locator('input');
        const shell = page.getByRole('dialog', {
          name: /Search this conversation|搜索当前会话/,
          exact: true,
        });
        await shell.evaluate(async (element) => {
          await Promise.all(
            element.getAnimations().map((animation) => animation.finished),
          );
        });
        const initialBox = await shell.boundingBox();
        await input.fill('中文检索');
        await expect(dialog.locator('mark')).toHaveText('中文检索');
        expect((await shell.boundingBox())!.height).toBe(initialBox!.height);
        expect((await shell.boundingBox())!.y).toBe(initialBox!.y);
        await input.fill('sampleNeedle');
        await expect(dialog.locator('mark')).toHaveText('sampleNeedle');
        expect((await shell.boundingBox())!.height).toBe(initialBox!.height);
        await input.fill('NO-SUCH-KEYWORD');
        await expect(dialog.locator('mark')).toHaveCount(0);
        expect((await shell.boundingBox())!.height).toBe(initialBox!.height);
        expect((await shell.boundingBox())!.y).toBe(initialBox!.y);
        await input.fill('sampleNeedle');
        await expect(dialog.locator('mark')).toHaveText('sampleNeedle');
        const box = await dialog.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        await page.screenshot({
          path: `/tmp/qwen-12231-search-${theme}-${language}-${width}.png`,
        });
        await input.fill('nonexistent-synthetic-keyword');
        await expect(dialog.locator('ol > li')).toHaveCount(0);
        await expect(dialog.getByRole('status')).toContainText(
          /No matching messages|没有|未找到/,
        );
        await input.press('Escape');
        await expect(dialog).toHaveCount(0);
        await expect(button).toBeFocused();
      });
    }
  }
}

test('search keyboard and previous/next controls wrap and Enter locates the selected result @smoke', async ({
  page,
  baseURL,
}) => {
  await setup(page, baseURL, { count: 12 });
  await searchButton(page).click();
  const dialog = page.locator('[data-conversation-search]');
  const input = dialog.getByRole('combobox');
  const listbox = dialog.getByRole('listbox');
  await expect(input).toHaveAttribute('aria-expanded', 'true');
  await expect(input).toHaveAttribute(
    'aria-controls',
    (await listbox.getAttribute('id'))!,
  );
  await input.fill('Synthetic message');
  const results = dialog.locator('ol button');
  await expect(results).toHaveCount(10);
  const active = dialog.locator('ol button[aria-current="true"]');
  await expect(active).toContainText('Synthetic message 0');
  await expect(input).toHaveAttribute(
    'aria-activedescendant',
    (await active.getAttribute('id'))!,
  );
  await input.press('ArrowUp');
  await expect(active).toContainText('Synthetic message 10');
  await input.press('ArrowDown');
  await expect(active).toContainText('Synthetic message 0');
  await input.press('ArrowDown');
  await expect(input).toBeFocused();
  await expect(active).toContainText(/Synthetic message 1$/);
  await dialog
    .getByRole('button', { name: 'Previous result', exact: true })
    .click();
  await expect(active).toContainText('Synthetic message 0');
  await dialog
    .getByRole('button', { name: 'Previous result', exact: true })
    .click();
  await expect(active).toContainText('Synthetic message 10');
  await dialog
    .getByRole('button', { name: 'Next result', exact: true })
    .click();
  await expect(active).toContainText('Synthetic message 0');
  await input.press('ArrowDown');
  await expect(input).toBeFocused();
  await expect(active).toContainText(/Synthetic message 1$/);
  const selectedOption = listbox.getByRole('option', { selected: true });
  await expect(selectedOption).toHaveCount(1);
  await expect(selectedOption).toContainText(/Synthetic message 1$/);
  await expect(input).toHaveAttribute(
    'aria-activedescendant',
    (await selectedOption.getAttribute('id'))!,
  );
  await input.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(
    page.locator('[data-web-shell-message-list] [class*="flash"]'),
  ).toContainText(/Synthetic message 1$/);
});

test('search stays reachable with the expanded rail and visible timeline', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await setup(page, baseURL);
  const button = searchButton(page);
  await expect(button).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: /Session timeline/ }),
  ).toBeVisible();
  await button.click();
  await expect(page.locator('[data-conversation-search] input')).toBeFocused();
});

test('unified search and outline keeps one aligned rail trigger, opens on outline, filters on typing, and mounts once in mobile header @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page, baseURL, { count: 24, history: true });

  const timeline = page.getByRole('navigation', {
    name: /Session timeline|会话时间线/,
  });
  await expect(timeline).toBeVisible();
  const railButtons = timeline.locator('[data-turn-outline-trigger]');
  await expect(railButtons).toHaveCount(1);
  const triggerBox = await railButtons.boundingBox();
  expect(triggerBox!.width).toBeLessThanOrEqual(20);
  expect(triggerBox!.height).toBe(24);
  const tickBox = await timeline
    .locator('li button span')
    .first()
    .boundingBox();
  expect(
    Math.abs(
      triggerBox!.x + triggerBox!.width / 2 - (tickBox!.x + tickBox!.width / 2),
    ),
  ).toBeLessThanOrEqual(1.5);

  await railButtons.click();
  const dialog = page.locator('[data-conversation-search]');
  const outline = dialog.locator('[data-turn-outline]');
  await expect(outline).toBeVisible();
  await expect(outline.locator('[data-outline-ordinal]')).toHaveCount(12);

  // Typing switches smoothly to search results without changing dialog height.
  const shell = page.getByRole('dialog');
  await shell.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations().map((animation) => animation.finished),
    );
  });
  const initialBox = await shell.boundingBox();
  const input = dialog.getByRole('combobox');
  await input.fill('unique-needle');
  await expect(outline).toHaveCount(0);
  await expect(
    dialog.getByRole('option').filter({ hasText: 'Archived UNIQUE-NEEDLE' }),
  ).toBeVisible();
  expect((await shell.boundingBox())!.height).toBe(initialBox!.height);

  // Clearing returns directly to the outline and selecting a turn jumps to it.
  await input.fill('');
  await expect(outline).toBeVisible();
  await outline.locator('[data-outline-ordinal="0"]').click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.locator('[data-history-viewport="historical"]'),
  ).toContainText('Synthetic message 0');

  // Narrow mobile viewport puts the single unified trigger in the standard chat header.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(timeline).toBeHidden();
  await expect(page.locator('[data-turn-outline-trigger]')).toHaveCount(1);
  await page.locator('[data-turn-outline-trigger]').click();
  await expect(page.locator('[data-turn-outline]')).toBeVisible();
});
