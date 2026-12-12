/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Mobile new-session usability: header context chips, bottom sheets, draft
// handoff, and the session-header New chat action. Runs under the
// `mobile-chromium` (Pixel 7) and `mobile-webkit` (iPhone 13) projects.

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

test('narrow mobile new-session header context, bottom sheets, draft handoff, and session header New chat @smoke', async ({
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
  // header context bar disappears and the direct New chat header button
  // (>= 44x44) leaves readable room for the title and starts a new session.
  await page.locator('[data-web-shell-composer-submit]').tap();
  const headerNewBtn = page.getByTestId('chat-header-new-session');
  await expect(headerNewBtn).toBeVisible({ timeout: 10_000 });
  await expect(headerContext).toHaveCount(0);
  const newBtnBox = (await headerNewBtn.boundingBox())!;
  expect(newBtnBox.width).toBeGreaterThanOrEqual(44);
  expect(newBtnBox.height).toBeGreaterThanOrEqual(44);
  // The slot keeps its width even when the title is null, so assert the text
  // itself is present and laid out, then that the slot still leaves readable
  // room and does not run under the button. A long title is EXPECTED to
  // ellipsize at 390px, so truncation itself is not a failure.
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
  expect(title.clientWidth).toBeGreaterThanOrEqual(60);
  expect(title.slotRight).toBeLessThanOrEqual(newBtnBox.x + 1);
  await page.screenshot({
    path: testInfo.outputPath('mobile-session-header-new-chat-390.png'),
  });
  await headerNewBtn.tap();
  await expect(headerContext).toBeVisible({ timeout: 10_000 });
  await expect(headerNewBtn).toHaveCount(0);
});
