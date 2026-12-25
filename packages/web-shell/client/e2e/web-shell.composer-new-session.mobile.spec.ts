/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Mobile new-session usability: header context chips, bottom sheets, draft
// handoff, and drawer New session flow without a redundant session-header
// button. Runs under the `mobile-chromium` (Pixel 7) and `mobile-webkit`
// (iPhone 13) projects.

import type { Locator } from '@playwright/test';
import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  installMockDaemon,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
import { createGitWorkspaceScenario } from './utils/gitScenario';

const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

test('workspace sheet leaves focus in the dialog its own row opened @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const scenario = createGitWorkspaceScenario({
    gitStatus: {
      v: 2,
      workspaceCwd: '/tmp/qwen-web-shell-e2e',
      branch: 'main',
    },
  });
  scenario.capabilities.features = [
    ...(scenario.capabilities.features ?? []),
    'dynamic_workspace_registration',
    'scratch_workspace_registration',
  ];
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const headerContext = page.locator(
    '[data-web-shell-mobile-empty-header-context]',
  );
  await expect(headerContext).toBeVisible({ timeout: 10_000 });
  await headerContext.locator('button[aria-label="Workspace"]').tap();
  const wsSheet = page.locator('[data-web-shell-workspace-sheet]');
  await expect(wsSheet).toBeVisible();
  let previousY: number | null = null;
  await expect
    .poll(
      async () => {
        const box = await wsSheet.boundingBox();
        if (!box) return false;
        const settled = previousY !== null && Math.abs(box.y - previousY) < 0.5;
        previousY = box.y;
        return settled;
      },
      { intervals: [80, 100, 120] },
    )
    .toBe(true);
  await wsSheet.getByTestId('workspace-sheet-new-existing').tap();
  const pathField = page.locator('#add-workspace-path');
  await expect(pathField).toBeVisible({ timeout: 10_000 });
  // vaul unmounts the sheet only after its exit animation, so the close-focus
  // handler runs LATER than the dialog's autofocus. It must not win.
  await expect(wsSheet).toHaveCount(0);
  await expect
    .poll(() =>
      pathField.evaluate((field) => {
        const dialog = field.closest('[role="dialog"]');
        return Boolean(
          dialog &&
            document.activeElement &&
            dialog.contains(document.activeElement),
        );
      }),
    )
    .toBe(true);
});

test('narrow mobile new-session header context, bottom sheets, draft handoff, and clean session header @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const scenario = createGitWorkspaceScenario({
    gitStatus: {
      v: 2,
      workspaceCwd: '/tmp/qwen-web-shell-e2e',
      branch: 'main',
    },
  });
  scenario.capabilities.features = [
    ...(scenario.capabilities.features ?? []),
    'dynamic_workspace_registration',
    'scratch_workspace_registration',
  ];
  scenario.capabilities.workspaces = [
    {
      id: 'primary',
      cwd: '/tmp/qwen-web-shell-e2e',
      primary: true,
      trusted: true,
    },
    { id: 'ws-2', cwd: '/tmp/mobile-app', primary: false, trusted: true },
    { id: 'ws-3', cwd: '/tmp/api-gateway', primary: false, trusted: true },
    { id: 'ws-4', cwd: '/tmp/design-system', primary: false, trusted: true },
    { id: 'ws-5', cwd: '/tmp/worker-service', primary: false, trusted: true },
  ];
  await installScenario(page, scenario, testInfo);
  await page.goto('/');

  const headerContext = page.locator(
    '[data-web-shell-mobile-empty-header-context]',
  );
  const workspaceBtn = headerContext.locator('button[aria-label="Workspace"]');
  const gitBtn = headerContext.getByTestId('git-mode-chip');
  const textarea = page.locator(COMPOSER_TEXTAREA);

  await expect(headerContext).toBeVisible({ timeout: 10_000 });
  await expect(workspaceBtn).toBeVisible();
  await expect(
    workspaceBtn.locator('[data-slot="select-value"]'),
  ).toBeVisible();
  await expect(gitBtn).toBeVisible();
  await expect(
    gitBtn.locator('[data-web-shell-git-branch-label]'),
  ).toBeVisible();
  await expect(
    page.locator('[data-web-shell-composer-context-row]'),
  ).toHaveCount(0);

  // Focus and type a draft — header context labels stay visible and tappable.
  await textarea.tap();
  await textarea.fill('Investigate iPhone checkout bug');
  await expect(
    workspaceBtn.locator('[data-slot="select-value"]'),
  ).toBeVisible();
  await expect(
    gitBtn.locator('[data-web-shell-git-branch-label]'),
  ).toBeVisible();
  expect((await workspaceBtn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await gitBtn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({
    path: testInfo.outputPath('mobile-new-session-390-focused.png'),
  });

  const waitForSheetSettled = async (sheet: Locator) => {
    await expect(sheet).toBeVisible();
    let previousY: number | null = null;
    await expect
      .poll(
        async () => {
          const box = await sheet.boundingBox();
          if (!box) return false;
          const settled =
            previousY !== null && Math.abs(box.y - previousY) < 0.5;
          previousY = box.y;
          return settled;
        },
        { intervals: [80, 100, 120] },
      )
      .toBe(true);
  };

  // Open workspace bottom sheet directly from focused typing state:
  // search box appears at 5+ workspaces, flat creation actions replace submenu.
  await workspaceBtn.tap();
  const wsSheet = page.locator('[data-web-shell-workspace-sheet]');
  await waitForSheetSettled(wsSheet);
  const wsSearch = wsSheet.getByTestId('workspace-sheet-search');
  await expect(wsSearch).toBeVisible();
  await expect(
    wsSheet.getByTestId('workspace-sheet-new-scratch'),
  ).toBeVisible();
  await expect(
    wsSheet.getByTestId('workspace-sheet-new-existing'),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('mobile-workspace-sheet-390.png'),
  });
  await wsSearch.fill('mobile-app');
  const filteredWs = wsSheet.getByRole('menuitemradio');
  await expect(filteredWs).toHaveCount(1);
  expect(
    (await filteredWs.first().boundingBox())!.height,
  ).toBeGreaterThanOrEqual(44);
  await filteredWs.first().tap();
  await expect(wsSheet).toHaveCount(0);
  await expect(workspaceBtn).toContainText('mobile-app');
  // Unsent draft carries over into the empty target workspace.
  await expect(textarea).toHaveValue('Investigate iPhone checkout bug');

  // Open Git mode bottom sheet from the header, verify one-tap switching to
  // Workspace and back, and verify unconfirmed branch input survives 390↔528
  // rotation across the header/composer handoff.
  await gitBtn.tap();
  const gitSheet = page.locator('[data-web-shell-git-mode-sheet]');
  await waitForSheetSettled(gitSheet);
  await workspaceBtn.tap();
  await expect(gitSheet).toHaveCount(0);
  await waitForSheetSettled(wsSheet);
  await gitBtn.tap();
  await expect(wsSheet).toHaveCount(0);
  await waitForSheetSettled(gitSheet);
  const newBranchRadio = gitSheet.getByRole('radio', { name: /New branch/i });
  expect((await newBranchRadio.boundingBox())!.height).toBeGreaterThanOrEqual(
    44,
  );
  await newBranchRadio.tap();
  const branchInput = gitSheet.getByTestId('git-mode-branch-input');
  await expect(branchInput).toBeVisible();
  await expect(branchInput).toHaveAttribute('autocapitalize', 'none');
  await expect(branchInput).toHaveAttribute('autocorrect', 'off');
  await branchInput.fill('feat/iphone-sheets');
  await page.setViewportSize({ width: 528, height: 844 });
  await expect(headerContext).toHaveCount(0);
  await expect(branchInput).toBeVisible();
  await expect(branchInput).toHaveValue('feat/iphone-sheets');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(headerContext).toBeVisible();
  await expect(branchInput).toBeVisible();
  await expect(branchInput).toHaveValue('feat/iphone-sheets');
  await waitForSheetSettled(gitSheet);
  await page.screenshot({
    path: testInfo.outputPath('mobile-git-mode-sheet-390.png'),
  });
  const confirmBranch = gitSheet.getByTestId('git-mode-confirm-branch');
  expect((await confirmBranch.boundingBox())!.height).toBeGreaterThanOrEqual(
    44,
  );
  await confirmBranch.tap();
  await expect(gitSheet).toHaveCount(0);
  await expect(gitBtn).toContainText('feat/iphone-sheets');

  // Open approval mode bottom sheet from the dedicated controls row.
  const modeBtn = page.locator('[data-web-shell-mode-button]');
  await modeBtn.tap();
  const modeSheet = page.locator('[data-web-shell-mode-sheet]');
  await waitForSheetSettled(modeSheet);
  await page.screenshot({
    path: testInfo.outputPath('mobile-mode-sheet-390.png'),
  });
  const modeOption = modeSheet
    .locator('button:not([data-web-shell-mode-sheet-done])')
    .nth(1);
  expect((await modeOption.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await modeOption.tap();
  await expect(modeSheet).toHaveCount(0);

  // Send the prompt to create a populated session, then verify the empty-state
  // header context bar disappears, no duplicate new-session icon crowds the
  // session header, the title gets full trailing room up to the More button,
  // and starting a new session via the drawer returns to the empty-state bar.
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect(headerContext).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByTestId('chat-header-new-session')).toHaveCount(0);
  const moreBtn = page.getByTestId('chat-header-more-actions');
  await expect(moreBtn).toBeVisible({ timeout: 10_000 });
  const moreBtnBox = (await moreBtn.boundingBox())!;
  expect(moreBtnBox.width).toBeGreaterThanOrEqual(44);
  expect(moreBtnBox.height).toBeGreaterThanOrEqual(44);
  const title = await page
    .getByTestId('chat-context-header')
    .locator('[class*="content"]')
    .first()
    .evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const textRect = range.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return {
        text: (element.textContent ?? '').trim(),
        textWidth: textRect.width,
        clientWidth: element.clientWidth,
        slotRight: box.right,
      };
    });
  expect(title.text.length).toBeGreaterThan(0);
  expect(title.textWidth).toBeGreaterThan(0);
  expect(title.clientWidth).toBeGreaterThanOrEqual(100);
  expect(title.slotRight).toBeLessThanOrEqual(moreBtnBox.x + 1);
  // Empty location wrapper must stay mounted and collapse via :empty so single-host
  // headers reclaim its margin while multi-host badges remain visible.
  const readLocationState = () =>
    page.getByTestId('chat-context-header').evaluate((header) => {
      const loc = header.querySelector('[data-testid="chat-header-location"]');
      if (!loc) {
        return { present: false, childCount: -1, display: '', footprint: -1 };
      }
      const style = getComputedStyle(loc);
      const rect = loc.getBoundingClientRect();
      const footprint =
        style.display === 'none'
          ? 0
          : rect.width +
            (parseFloat(style.marginLeft) || 0) +
            (parseFloat(style.marginRight) || 0);
      return {
        present: true,
        childCount: loc.childNodes.length,
        display: style.display,
        footprint,
      };
    });
  expect(await readLocationState()).toEqual({
    present: true,
    childCount: 0,
    display: 'none',
    footprint: 0,
  });
  expect(moreBtnBox.x - title.slotRight).toBeLessThanOrEqual(2);
  await page.screenshot({
    path: testInfo.outputPath('mobile-session-header-390.png'),
  });

  // Multi-host liveness: a populated WorkspaceLocation chip must remain visible
  // (not hidden by .location:empty) and collapse again once single-host returns.
  await page.route('https://remote.example/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{}',
    }),
  );
  await page.evaluate(() => {
    localStorage.setItem(
      'qwen-workspace-hosts',
      JSON.stringify([{ origin: 'https://remote.example', workspaces: [] }]),
    );
    window.dispatchEvent(new Event('qwen-workspace-hosts'));
  });
  const locationChip = page
    .getByTestId('chat-header-location')
    .getByTestId('workspace-location');
  await expect(locationChip).toBeVisible();
  const multiHostLocation = await readLocationState();
  expect(multiHostLocation.present).toBe(true);
  expect(multiHostLocation.childCount).toBe(1);
  expect(multiHostLocation.display).toBe('flex');
  expect(multiHostLocation.footprint).toBeGreaterThan(0);
  await page.evaluate(() => {
    localStorage.removeItem('qwen-workspace-hosts');
    window.dispatchEvent(new Event('qwen-workspace-hosts'));
  });
  await expect.poll(readLocationState).toEqual({
    present: true,
    childCount: 0,
    display: 'none',
    footprint: 0,
  });

  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  const drawerNewBtn = page
    .getByRole('button', { name: 'New session', exact: true })
    .first();
  await expect(drawerNewBtn).toBeVisible();
  expect((await drawerNewBtn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await drawerNewBtn.tap();
  await expect(headerContext).toBeVisible({ timeout: 10_000 });
});
