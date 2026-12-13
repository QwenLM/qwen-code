import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const SUMMARY_TABLE_MARKDOWN = [
  '## PR Summary Table',
  '',
  '| 切片 | 子会话 | 目标分支 | 核心范围 |',
  '| :--- | :--- | :--- | :--- |',
  '| **PR 1** | [b9b2d107](qwen-session://b9b2d107-9f37-4f4f-be7c-df5915183b59) | `fix/web-shell-mobile-sidebar-readability` | 移动端两行会话布局与标题省略号（解决 0px 挤压与硬切半字）、合并运行态双指示器、触屏点击侧栏 PR 徽章改开 `SessionActionSheet`、修复 `Home` tooltip 遮挡、多选圆圈重叠、`⋮` 10px 错位、窄屏 `SessionDetailsTooltip` 抑制 |',
  '| **PR 2** | [82a4c02b](qwen-session://82a4c02b-c8d2-490d-bdcb-45321482dfa4) | `perf/web-shell-sidebar-multi-workspace-mobile-ux` | 消除多 Workspace 首屏 4 路重复 `/sessions` 请求风暴（附 24-workspace 实测 A/B 数据）、`WorkspaceSection` 加载骨架、移动端 `Display options` / `WorkspaceMenu` 改 Bottom Sheet 与路径防孤字断行 |',
].join('\n');

async function openTableSession(
  page: Page,
  testInfo: TestInfo,
  options: {
    streaming?: boolean;
    theme?: 'light' | 'dark';
    markdown?: string;
  } = {},
) {
  const events = options.streaming
    ? [userTextEvent('Summarize the split PRs.', { id: 1 })]
    : [
        userTextEvent('Summarize the split PRs.', { id: 1 }),
        assistantTextEvent(options.markdown ?? SUMMARY_TABLE_MARKDOWN, {
          id: 2,
        }),
        turnCompleteEvent('prompt-table-mobile', { id: 3 }),
      ];

  const scenario = createWebShellDaemonScenario({ events });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=${
      options.theme ?? 'light'
    }&lang=en`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  if (options.streaming) {
    await daemon.sendEvent(
      assistantTextEvent(SUMMARY_TABLE_MARKDOWN, {
        id: 2,
        sessionId: scenario.sessionId,
      }),
    );
  }
  await expect(
    page.getByRole('heading', { name: 'PR Summary Table' }),
  ).toBeVisible();
  return { daemon, scenario };
}

test.describe('mobile adaptive table and landscape fullscreen', () => {
  test('allows one-finger swipes in rotated fullscreen tables and cell details @smoke', async ({
    page,
    browserName,
  }, testInfo) => {
    await openTableSession(page, testInfo, {
      markdown:
        '## PR Summary Table\n\n| A | B |\n| --- | --- |\n' +
        '| alpha | beta |\n'.repeat(40) +
        `| last | ${'long text '.repeat(300)} |`,
    });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).tap();
    const scroller = page
      .locator('[data-table-fullscreen-landscape="true"] table')
      .locator('..');
    await expect(scroller).toHaveCSS('overscroll-behavior', 'contain');
    const cdp =
      browserName === 'chromium'
        ? await page.context().newCDPSession(page)
        : null;
    const swipe = async (target: Locator) => {
      await expect(target).toBeVisible();
      expect(
        await target.evaluate((el) => el.scrollHeight > el.clientHeight),
      ).toBe(true);
      expect(await target.evaluate((el) => el.scrollTop)).toBe(0);
      if (!cdp) {
        // Playwright WebKit only injects native taps. Check the handoff to
        // native scrolling, not scrollTop: untrusted events cannot scroll.
        const result = await target.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const x = rect.left + rect.width / 3;
          const y = rect.top + rect.height / 3;
          const hit = document.elementFromPoint(x, y);
          if (!hit || !el.contains(hit))
            throw new Error('Swipe missed the scroller');
          let escaped = false;
          const observe = () => {
            escaped = true;
          };
          document.addEventListener('touchmove', observe);
          try {
            const send = (type: string, dx: number) => {
              // Mobile WebKit exposes Touch but rejects its constructor.
              const touch = {
                identifier: 1,
                target: hit,
                clientX: x + dx,
                clientY: y,
              };
              const touches = type === 'touchend' ? [] : [touch];
              const event = new Event(type, {
                bubbles: true,
                cancelable: true,
              });
              return hit.dispatchEvent(
                Object.assign(event, {
                  touches,
                  targetTouches: touches,
                  changedTouches: [touch],
                }),
              );
            };
            send('touchstart', 0);
            const allowed = send('touchmove', 40);
            send('touchend', 40);
            return { allowed, escaped };
          } finally {
            document.removeEventListener('touchmove', observe);
          }
        });
        expect(result).toEqual({ allowed: true, escaped: false });
        return;
      }
      const { x, y, width, height } = (await target.boundingBox())!;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: x + width / 3, y: y + height / 3 }],
      });
      for (const dx of [20, 40, 70, 100])
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: x + width / 3 + dx, y: y + height / 3 }],
        });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      await expect
        .poll(() => target.evaluate((el) => el.scrollTop), { timeout: 3000 })
        .toBeGreaterThan(0);
    };
    await swipe(scroller);
    await scroller
      .locator('td[data-row-index="40"][data-column-index="1"]')
      .dblclick();
    const detail = page
      .getByRole('dialog', { name: 'Current field value' })
      .locator('.overflow-auto');
    await swipe(detail);
  });

  test('allocates adaptive widths to mixed short and wide columns in portrait @smoke', async ({
    page,
  }, testInfo) => {
    await openTableSession(page, testInfo);
    const fullscreenButton = page.getByRole('button', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(fullscreenButton).toBeVisible();

    const headerMetrics = await page
      .locator('thead th:not(:first-child)')
      .evaluateAll((headers) =>
        headers.map((header) => {
          const label = header.querySelector<HTMLElement>(
            '[data-overflow-tooltip="header"]',
          );
          return {
            width: Math.round(header.getBoundingClientRect().width),
            hasLabel: label !== null,
            truncated: label
              ? label.scrollWidth > label.clientWidth + 1
              : false,
          };
        }),
      );

    expect(headerMetrics).toHaveLength(4);
    // A missing label must fail loudly instead of reading as "not truncated".
    expect(headerMetrics.every((metric) => metric.hasLabel)).toBe(true);
    const [sliceCol, sessionCol, branchCol, scopeCol] = headerMetrics;
    // Narrow identifier columns stay compact (< 145px) and do not truncate their headers
    expect(sliceCol!.width).toBeLessThan(135);
    expect(sessionCol!.width).toBeLessThan(150);
    expect(sliceCol!.truncated).toBe(false);
    expect(sessionCol!.truncated).toBe(false);
    // Widths grow with content from slice -> branch -> scope
    expect(sliceCol!.width).toBeLessThan(branchCol!.width);
    expect(branchCol!.width).toBeLessThan(scopeCol!.width);
    expect(scopeCol!.width).toBeGreaterThan(sliceCol!.width * 2);
  });

  test('opens top-left fullscreen in rotated landscape on portrait phones and disengages rotation on physical landscape @smoke', async ({
    page,
  }, testInfo) => {
    await openTableSession(page, testInfo);
    const viewport = page.viewportSize()!;
    expect(viewport.width).toBeLessThan(viewport.height);

    const fullscreenButton = page.getByRole('button', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(fullscreenButton).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('table-inline-portrait.png'),
    });
    await fullscreenButton.click();

    const dialog = page.getByRole('dialog', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute(
      'data-table-fullscreen-landscape',
      'true',
    );

    const rotatedGeometry = await dialog.evaluate((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      const scroller = element.querySelector<HTMLElement>('[tabindex="0"]');
      const table = element.querySelector<HTMLElement>('table');
      const headers = Array.from(
        element.querySelectorAll<HTMLElement>('thead th:not(:first-child)'),
      ).map((header) => {
        const label = header.querySelector<HTMLElement>(
          '[data-overflow-tooltip="header"]',
        );
        return {
          visualWidth: Math.round(header.getBoundingClientRect().height),
          hasLabel: label !== null,
          truncated: label ? label.scrollWidth > label.clientWidth + 1 : false,
        };
      });
      return {
        transform: style.transform,
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        scrollerClientWidth: scroller?.clientWidth ?? 0,
        tableOffsetWidth: table?.offsetWidth ?? 0,
        headers,
      };
    });

    // Rotated 90deg clockwise covers the full portrait viewport while giving the
    // table scroller the long dimension as its inline width and fitting all 4
    // columns side-by-side without clipping or header truncation.
    expect(rotatedGeometry.transform).toMatch(/matrix\(0,\s*1,\s*-1,\s*0/);
    expect(rotatedGeometry.rect.x).toBeCloseTo(0, -1);
    expect(rotatedGeometry.rect.y).toBeCloseTo(0, -1);
    expect(rotatedGeometry.rect.width).toBeCloseTo(viewport.width, -1);
    expect(rotatedGeometry.rect.height).toBeCloseTo(viewport.height, -1);
    expect(rotatedGeometry.scrollerClientWidth).toBeGreaterThanOrEqual(
      viewport.height - 8,
    );
    expect(rotatedGeometry.tableOffsetWidth).toBeLessThanOrEqual(
      rotatedGeometry.scrollerClientWidth + 1,
    );
    expect(rotatedGeometry.headers).toHaveLength(4);
    expect(rotatedGeometry.headers.every((header) => header.hasLabel)).toBe(
      true,
    );
    expect(rotatedGeometry.headers[0]!.visualWidth).toBeLessThan(135);
    expect(rotatedGeometry.headers[0]!.truncated).toBe(false);
    expect(rotatedGeometry.headers[1]!.truncated).toBe(false);
    expect(rotatedGeometry.headers[2]!.truncated).toBe(false);
    expect(rotatedGeometry.headers[3]!.truncated).toBe(false);
    expect(rotatedGeometry.headers[3]!.visualWidth).toBeGreaterThan(
      rotatedGeometry.headers[0]!.visualWidth * 1.5,
    );
    await page.screenshot({
      path: testInfo.outputPath('table-fullscreen-landscape.png'),
    });

    // Toolbar dropdown opens inside the rotated portal root and stays on screen
    await dialog.getByRole('button', { name: 'Table density' }).click();
    const densityMenu = page.getByRole('menu', { name: 'Table density' });
    await expect(densityMenu).toBeVisible();
    const menuBox = await densityMenu.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(menuBox!.x).toBeGreaterThanOrEqual(-1);
    expect(menuBox!.y).toBeGreaterThanOrEqual(-1);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(viewport.width + 2);
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(
      viewport.height + 2,
    );
    await densityMenu
      .getByRole('menuitemradio', { name: 'Compact', exact: true })
      .click();
    await expect(
      dialog.getByRole('button', { name: 'Table density' }),
    ).toContainText('Compact density');

    // Row details expand cleanly inside the rotated stage
    await dialog
      .getByRole('button', { name: 'View details for row 1', exact: true })
      .click();
    await expect(
      dialog.getByRole('button', {
        name: 'Hide details for row 1',
        exact: true,
      }),
    ).toBeVisible();

    // The nested cell-detail dialog is portalled into the rotated stage, whose
    // transformed DialogContent is its containing block: it must stay inside
    // the rotated frame rather than being centred on the physical viewport.
    const cell = dialog.locator(
      'td[data-row-index="0"][data-column-index="3"]',
    );
    const cellDialog = page.getByRole('dialog', {
      name: 'Current field value',
    });
    await cell.dblclick();
    await expect(cellDialog).toBeVisible();
    await expect(cellDialog).toContainText('移动端两行会话布局');
    const cellBox = await cellDialog.boundingBox();
    expect(cellBox).not.toBeNull();
    expect(cellBox!.x).toBeGreaterThanOrEqual(-1);
    expect(cellBox!.y).toBeGreaterThanOrEqual(-1);
    expect(cellBox!.x + cellBox!.width).toBeLessThanOrEqual(viewport.width + 2);
    expect(cellBox!.y + cellBox!.height).toBeLessThanOrEqual(
      viewport.height + 2,
    );
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(1);

    // Use touch input rather than dblclick: WebKit need not synthesize one.
    await cell.tap({ trial: true });
    const box = (await cell.boundingBox())!;
    const tap = () =>
      page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await tap();
    await tap();
    await expect(cellDialog).toBeVisible();
    await expect(cellDialog).toContainText('移动端两行会话布局');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();

    // Physically rotating the phone to landscape clears CSS rotation so the
    // table never double-rotates.
    await page.setViewportSize({
      width: viewport.height,
      height: viewport.width,
    });
    await expect(dialog).not.toHaveAttribute(
      'data-table-fullscreen-landscape',
      'true',
    );
    const physicalLandscapeGeometry = await dialog.evaluate((element) => ({
      transform: getComputedStyle(element).transform,
      rect: element.getBoundingClientRect(),
    }));
    expect(physicalLandscapeGeometry.transform).toBe('none');
    expect(physicalLandscapeGeometry.rect.width).toBeCloseTo(
      viewport.height,
      -1,
    );
    expect(physicalLandscapeGeometry.rect.height).toBeCloseTo(
      viewport.width,
      -1,
    );

    // Rotating back to portrait restores the rotated landscape fullscreen stage
    await page.setViewportSize(viewport);
    await expect(dialog).toHaveAttribute(
      'data-table-fullscreen-landscape',
      'true',
    );

    // Exit fullscreen cleanly returns to inline portrait table
    await dialog
      .getByRole('button', { name: 'Exit fullscreen', exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(fullscreenButton).toBeVisible();
  });

  test('anchors the first-column context menu at the pointer inside the rotated landscape stage @smoke', async ({
    page,
  }, testInfo) => {
    await openTableSession(page, testInfo);
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(dialog).toHaveAttribute(
      'data-table-fullscreen-landscape',
      'true',
    );

    const pointer = await dialog.evaluate((element) => {
      const header = element.querySelectorAll('thead th')[1] as HTMLElement;
      const rect = header.getBoundingClientRect();
      const clientX = Math.round(rect.x + rect.width / 2);
      const clientY = Math.round(rect.y + rect.height / 2);
      header.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY,
        }),
      );
      return { clientX, clientY };
    });

    const menu = dialog.locator('[role="menu"][class*="columnContextMenu"]');
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    const viewport = page.viewportSize()!;

    // The transformed dialog is the menu's containing block, so its visual top
    // edge sits at the pointer's Y and its visual right edge at the pointer's X.
    // Feeding raw viewport coordinates put the top edge 87px below and the right
    // edge 41px left of the pointer on a 412x839 Pixel 7.
    expect(box.y).toBeGreaterThanOrEqual(pointer.clientY - 2);
    expect(box.y).toBeLessThanOrEqual(pointer.clientY + 2);
    expect(box.x + box.width).toBeGreaterThanOrEqual(pointer.clientX - 2);
    expect(box.x + box.width).toBeLessThanOrEqual(pointer.clientX + 2);
    expect(box.x).toBeGreaterThanOrEqual(-1);
    expect(box.y).toBeGreaterThanOrEqual(-1);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);

    // The action is reachable from inside the rotated stage.
    await menu.getByRole('menuitem').click();
    await expect(menu).toHaveCount(0);
  });

  test('locks column widths during streaming and upgrades to adaptive widths once settled @smoke', async ({
    page,
  }, testInfo) => {
    const { daemon, scenario } = await openTableSession(page, testInfo, {
      streaming: true,
    });

    const streamingTable = page.locator('table[data-streaming-table="true"]');
    await expect(streamingTable).toBeVisible();
    expect(
      await streamingTable.evaluate((el) => getComputedStyle(el).tableLayout),
    ).toBe('fixed');

    const widths = () =>
      streamingTable
        .locator('thead th')
        .evaluateAll((headers) =>
          headers.map((h) => h.getBoundingClientRect().width),
        );
    const before = await widths();
    expect(before).toHaveLength(4);
    expect(Math.min(...before)).toBeGreaterThan(0);
    const token = 'extended'.repeat(60);
    await daemon.sendEvent(
      assistantTextEvent(`\n| PR 3 | new | branch | ${token} |`, {
        id: 3,
        sessionId: scenario.sessionId,
      }),
    );
    await expect(streamingTable.locator('tbody tr')).toHaveCount(3);
    const cell = streamingTable.locator('tbody tr:last-child td:last-child');
    await expect(cell).toHaveText(token);
    await expect(cell).toHaveCSS('overflow-wrap', 'anywhere');
    const overflow = await cell.evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    expect(await widths()).toEqual(before);
    await daemon.sendEvent(
      turnCompleteEvent('prompt-table-mobile', {
        id: 4,
        sessionId: scenario.sessionId,
      }),
    );

    await expect(
      page.getByRole('button', { name: 'Fullscreen', exact: true }),
    ).toBeVisible();
    const headerWidths = await page
      .locator('thead th:not(:first-child)')
      .evaluateAll((headers) =>
        headers.map((header) =>
          Math.round(header.getBoundingClientRect().width),
        ),
      );
    expect(headerWidths[0]!).toBeLessThan(135);
    expect(headerWidths[3]!).toBeGreaterThan(headerWidths[0]! * 2);
  });

  test('resolves the dark token set for menus portalled into the rotated landscape stage @smoke', async ({
    page,
  }, testInfo) => {
    await openTableSession(page, testInfo, { theme: 'dark' });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(dialog).toHaveAttribute(
      'data-table-fullscreen-landscape',
      'true',
    );
    await dialog.getByRole('button', { name: 'Table density' }).click();
    const densityMenu = page.getByRole('menu', { name: 'Table density' });
    await expect(densityMenu).toBeVisible();

    const tokens = await page.evaluate(() => {
      const roots = Array.from(
        document.querySelectorAll<HTMLElement>('[data-web-shell-portal-root]'),
      );
      const landscape = roots[roots.length - 1]!;
      const menu = document.querySelector<HTMLElement>(
        '[role="menu"][aria-label="Table density"]',
      )!;
      return {
        rootCount: roots.length,
        landscapeHasDark: landscape.classList.contains('dark'),
        landscapePopover: getComputedStyle(landscape)
          .getPropertyValue('--popover')
          .trim(),
        outerPopover: getComputedStyle(roots[0]!)
          .getPropertyValue('--popover')
          .trim(),
        menuBackground: getComputedStyle(menu).backgroundColor,
      };
    });

    expect(tokens.rootCount).toBe(2);
    // globals.css keys the dark token set on the scope element itself, so the
    // rotated stage's own portal root must carry the class.
    expect(tokens.landscapeHasDark).toBe(true);
    expect(tokens.landscapePopover).toBe(tokens.outerPopover);
    expect(tokens.menuBackground).not.toBe('rgb(255, 255, 255)');
  });

  test('keeps rotated filter popovers and cell dialogs clear of software-keyboard inset @smoke', async ({
    page,
  }, testInfo) => {
    await openTableSession(page, testInfo, { theme: 'dark' });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(dialog).toHaveAttribute(
      'data-table-fullscreen-landscape',
      'true',
    );

    const insetPx = 300;
    await dialog.getByRole('button', { name: 'Filter 切片' }).click();
    const popover = dialog.locator('[data-slot="popover-content"]');
    await expect(popover).toBeVisible();
    // WebKit does not always scroll the transcript when the viewport shrinks.
    await page
      .locator('[data-web-shell-root]')
      .first()
      .dispatchEvent('scroll', { bubbles: false });
    await expect(popover).toBeVisible();
    // Simulate only the viewport change; the app must propagate it to portals.
    const viewport = await page.evaluate((px) => {
      const vv = window.visualViewport!;
      Object.defineProperty(vv, 'height', {
        configurable: true,
        value: window.innerHeight - px,
      });
      vv.dispatchEvent(new Event('resize'));
      return { width: window.innerWidth, height: vv.height };
    }, insetPx);
    await expect(dialog).toHaveCSS(
      '--web-shell-visual-viewport-inset-bottom',
      `${insetPx}px`,
    );
    const expectVisibleBounds = async (surface: Locator) => {
      await expect(surface).toBeVisible();
      await expect
        .poll(() =>
          surface.evaluate((el, { width, height }) => {
            const r = el.getBoundingClientRect();
            return (
              r.width > 0 &&
              r.height > 0 &&
              r.left >= 0 &&
              r.top >= 0 &&
              r.right <= width + 1 &&
              r.bottom <= height + 1
            );
          }, viewport),
        )
        .toBe(true);
    };
    await expectVisibleBounds(popover);
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    await dialog.getByRole('button', { name: 'Table density' }).click();
    const menu = page.getByRole('menu', { name: 'Table density' });
    await expectVisibleBounds(menu);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    // 2) Nested cell dialog must stay vertically centered in the rotated stage
    //    (not shifted off the visual top edge = physical right) and clear of
    //    the physical-bottom keyboard band.
    const cell = dialog.locator(
      'td[data-row-index="0"][data-column-index="3"]',
    );
    await cell.dblclick();
    const cellDialog = dialog
      .locator('[data-web-shell-portal-root] [data-slot="dialog-content"]')
      .first();
    await expectVisibleBounds(cellDialog);
  });
});
