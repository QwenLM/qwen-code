import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type MockDaemonController,
} from './utils/mockDaemon';
import {
  completeReplay,
  fillComposer,
  submitLocalCommand,
} from './visuals/harness';

const modeButton = '[data-web-shell-mode-button]';
const menuOptions = '[data-web-shell-toolbar-popover] button[title]';
const dialogOptions = '[data-web-shell-approval-mode-option]';
const slashOptions = '[data-web-shell-slash-menu] [role="option"]';

async function openShell(
  page: Page,
  info: TestInfo,
  options: {
    host?: string[];
    hidden?: string[];
    setting?: unknown;
    currentMode?: string;
    sideTask?: boolean;
  } = {},
) {
  const scenario = createWebShellDaemonScenario({
    currentMode: options.currentMode ?? 'default',
  });
  scenario.capabilities.features.push('workspace_qualified_rest_core');
  if (options.setting !== undefined) {
    scenario.settings.settings.push({
      key: 'ui.allowedApprovalModes',
      type: 'array',
      label: 'Allowed Approval Modes',
      category: 'UI',
      requiresRestart: false,
      default: undefined,
      values: { effective: options.setting },
    });
  }
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  if (options.sideTask) {
    scenario.capabilities.features.push('session_side_task');
    await page.route(`**/session/${scenario.sessionId}/side-task`, (route) =>
      route.fulfill({
        json: {
          sessionId: 'previous-session',
          workspaceCwd: scenario.workspaceCwd,
          attached: false,
          clientId: 'side-task-fixture-client',
          createdAt: '2026-07-03T00:00:00.000Z',
          hasActivePrompt: false,
          displayName: 'Side task',
          parentSessionId: scenario.sessionId,
          state: scenario.state,
        },
      }),
    );
  }
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
  });
  if (options.host !== undefined) params.set('allowed', options.host.join(','));
  for (const name of options.hidden ?? []) params.append('hidden', name);
  if (options.currentMode === 'plan') params.set('plan', 'true');
  await page.goto(`/e2e/approval-mode-harness.html?${params}`);
  await page.getByRole('button', { name: /^E2E Harness Session/ }).click();
  await completeReplay(page, daemon, scenario.sessionId);
  await expect(page.locator(modeButton)).toBeVisible();
  return daemon;
}

async function expectChoices(page: Page, modes: string[]) {
  await page.locator(modeButton).click();
  await expect(page.locator(menuOptions)).toHaveCount(modes.length);
  const diagnostics = page.locator('[data-web-shell-auto-diagnostics]');
  const count = modes.includes('auto') ? 1 : 0;
  await expect(
    page.locator('[data-web-shell-mode-popover]').locator(diagnostics),
  ).toHaveCount(count);
  for (const [index, mode] of modes.entries()) {
    const option = page.locator(menuOptions).nth(index);
    await expect(option).toHaveAttribute('data-model-id', mode);
    await expect(option).toContainText(
      mode === 'auto' ? 'Auto (automatic approval)' : `(${mode})`,
    );
  }
  await page.keyboard.press('Escape');
  await submitLocalCommand(page, '/approval-mode');
  await expect(page.locator(dialogOptions)).toHaveCount(modes.length);
  await expect(diagnostics).toHaveCount(count);
  await expect(page.getByRole('listbox').locator(diagnostics)).toHaveCount(0);
  expect(
    await page
      .locator(dialogOptions)
      .evaluateAll((elements) =>
        elements.map((element) => element.getAttribute('data-mode-id')),
      ),
  ).toEqual(modes);
  await page.keyboard.press('Escape');
}

function modeRequests(daemon: MockDaemonController) {
  return daemon.requests.filter((request) =>
    request.path.endsWith('/approval-mode'),
  );
}

async function expectApprovalCommandInHelp(page: Page, count: 0 | 1) {
  await submitLocalCommand(page, '/help');
  await page.getByRole('button', { name: 'Built-in commands' }).click();
  const rows = page.locator('article button');
  await expect(rows.filter({ hasText: '/help' }).first()).toBeVisible();
  await expect(rows.filter({ hasText: '/approval-mode' })).toHaveCount(count);
  await page.keyboard.press('Escape');
}

async function expectCycle(
  page: Page,
  daemon: MockDaemonController,
  modes: string[],
) {
  for (const mode of modes) {
    const previousCount = modeRequests(daemon).length;
    await page.locator('[data-web-shell-composer-editor] .cm-content').focus();
    await page.keyboard.press('Shift+Tab');
    await expect
      .poll(() => modeRequests(daemon).length)
      .toBe(previousCount + 1);
    expect(modeRequests(daemon).at(-1)?.body).toMatchObject({ mode });
    await expect(page.locator(modeButton)).toBeEnabled();
  }
}

test('default keeps all four choices and existing cycle @smoke', async ({
  page,
}, info) => {
  const daemon = await openShell(page, info);
  await expectChoices(page, ['default', 'auto-edit', 'auto', 'yolo']);
  await expectCycle(page, daemon, ['auto-edit', 'auto', 'yolo', 'default']);
});

test('workspace settings filter the dropdown, dialog, and cycle @smoke', async ({
  page,
}, info) => {
  const daemon = await openShell(page, info, { setting: ['auto', 'default'] });
  await expectChoices(page, ['default', 'auto']);
  await expectCycle(page, daemon, ['auto', 'default']);
});

test('host overrides settings and preserves an excluded current mode', async ({
  page,
}, info) => {
  const daemon = await openShell(page, info, {
    setting: ['auto'],
    host: ['yolo', 'default', 'yolo'],
    currentMode: 'auto-edit',
  });
  await expect(page.locator(modeButton)).toHaveAccessibleDescription(
    'Auto Edit',
  );
  await expectChoices(page, ['default', 'yolo']);
  expect(modeRequests(daemon)).toHaveLength(0);
  await expectCycle(page, daemon, ['default', 'yolo', 'default']);
});

test('empty host override disables selection and cycling but keeps /approval-mode discoverable @smoke', async ({
  page,
}, info) => {
  const daemon = await openShell(page, info, {
    setting: ['default', 'auto'],
    host: [],
  });
  await expect(page.locator(modeButton)).toBeDisabled();
  await page.locator('[data-web-shell-composer-editor] .cm-content').focus();
  await page.keyboard.press('Shift+Tab');
  await fillComposer(page, '/approv');
  await expect(
    page.locator(slashOptions).filter({ hasText: '/approval-mode' }),
  ).toBeVisible();
  await submitLocalCommand(page, '/approval-mode');
  await expect(
    page.locator('[data-web-shell-approval-mode-dialog]'),
  ).toBeVisible();
  await expect(page.locator(dialogOptions)).toHaveCount(0);
  expect(modeRequests(daemon)).toHaveLength(0);
  await page.keyboard.press('Escape');
  await expectApprovalCommandInHelp(page, 1);
});

test('singleton current mode does not submit a redundant request', async ({
  page,
}, info) => {
  const daemon = await openShell(page, info, { host: ['default'] });
  await expectChoices(page, ['default']);
  await page.locator('[data-web-shell-composer-editor] .cm-content').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator(modeButton)).toBeEnabled();
  expect(modeRequests(daemon)).toHaveLength(0);
});

test('empty allowlist keeps Plan independently dismissible', async ({
  page,
}, info) => {
  const daemon = await openShell(page, info, { host: [], currentMode: 'plan' });
  await expect(page.locator(modeButton)).toBeDisabled();
  await page.locator('[data-web-shell-plan-chip]').click();
  await expect.poll(() => modeRequests(daemon).length).toBe(1);
  expect(modeRequests(daemon)[0].body).toMatchObject({
    mode: 'default',
    planMode: false,
  });
  await expect(page.locator('[data-web-shell-plan-chip]')).toHaveCount(0);
});

test('Plan menu keeps its checked state visible in forced colors', async ({
  page,
}, info) => {
  await page.emulateMedia({ forcedColors: 'active' });
  const daemon = await openShell(page, info, { currentMode: 'plan' });
  const trigger = page.getByTestId('composer-add-menu-trigger');
  const plan = page.getByTestId('composer-add-menu-plan');
  const indicator = plan.locator('[data-checked]');
  const thumb = indicator.locator(':scope > span');
  const visibleIndicator = async () => {
    const colors = await indicator.evaluate((element) => ({
      track: getComputedStyle(element).backgroundColor,
      thumb: getComputedStyle(element.firstElementChild!).backgroundColor,
      outline: getComputedStyle(element).outlineStyle,
    }));
    expect(colors.thumb).not.toBe(colors.track);
    expect(colors.outline).toBe('solid');
    return (await thumb.boundingBox())!.x - (await indicator.boundingBox())!.x;
  };

  await trigger.click();
  await expect(plan).toHaveAttribute('aria-checked', 'true');
  const checkedPosition = await visibleIndicator();
  await plan.screenshot({ path: info.outputPath('plan-forced-checked.png') });
  await plan.click();
  await expect.poll(() => modeRequests(daemon).length).toBe(1);
  await expect(trigger).toBeEnabled();
  await trigger.click();
  await expect(plan).toHaveAttribute('aria-checked', 'false');
  const uncheckedPosition = await visibleIndicator();
  expect(checkedPosition).toBeGreaterThan(uncheckedPosition);
  await plan.screenshot({ path: info.outputPath('plan-forced-unchecked.png') });
});

test('dynamic host changes update an open picker', async ({ page }, info) => {
  const daemon = await openShell(page, info);
  await page.locator(modeButton).click();
  await expect(page.locator(menuOptions)).toHaveCount(4);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('approval-modes-change', { detail: ['default', 'auto'] }),
    ),
  );
  await expect(page.locator(menuOptions)).toHaveCount(2);
  const directory = resolve('../../.qwen/e2e-tests/approval-mode-evidence');
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: resolve(directory, 'allowed-default-auto-menu.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
  await submitLocalCommand(page, '/approval-mode');
  await expect(page.locator(dialogOptions)).toHaveCount(2);
  await page.screenshot({
    path: resolve(directory, 'allowed-default-auto-dialog.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await page.keyboard.press('ArrowDown');
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('approval-modes-change', { detail: ['yolo'] }),
    ),
  );
  await expect(page.locator(dialogOptions)).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect.poll(() => modeRequests(daemon).length).toBe(1);
  expect(modeRequests(daemon)[0].body).toMatchObject({ mode: 'yolo' });
});

test('emptying the allowlist under an open picker hands focus to the composer', async ({
  page,
}, info) => {
  await openShell(page, info);
  await page.locator(modeButton).click();
  await expect(page.locator(menuOptions)).toHaveCount(4);
  // The trigger becomes disabled and the open menu closes in the same commit;
  // the browser drops their focus to the body and the handoff must catch it.
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('approval-modes-change', { detail: [] }),
    ),
  );
  await expect(page.locator(menuOptions)).toHaveCount(0);
  await expect(page.locator(modeButton)).toBeDisabled();
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeFocused();
});

async function expectApprovalCommandHidden(page: Page, scope: Locator) {
  const editor = scope.locator('[data-web-shell-composer-editor] .cm-content');
  const options = page.locator(slashOptions);
  await editor.click();
  await page.keyboard.type('/hel');
  await expect(options.filter({ hasText: '/help' }).first()).toBeVisible();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('/approv');
  await expect(editor).toHaveText('/approv');
  await expect(options.filter({ hasText: '/help' })).toHaveCount(0);
  await expect(options.filter({ hasText: '/approval-mode' })).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
}

test('both split panes respect host mode choices and hide only built-ins @smoke', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const scenario = createWebShellDaemonScenario({
    supportedCommands: {
      availableCommands: [
        {
          name: 'diff',
          description: 'Compare project snapshots',
          _meta: { source: 'skill-dir-command', isSkill: true },
        },
        {
          name: 'log',
          description: 'Project log',
          _meta: { source: 'custom-command' },
        },
      ],
      availableSkills: ['diff'],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
    allowed: 'default,auto',
    hidden: ' /APPROVAL-MODE ',
    scope: 'builtins',
    split: `${scenario.sessionId},previous-session`,
  });
  params.append('hidden', 'diff');
  params.append('hidden', 'log');
  await page.goto(`/e2e/approval-mode-harness.html?${params}`);
  const panes = page.getByTestId('chat-pane');
  await panes.first().waitFor();
  await completeReplay(page, daemon, scenario.sessionId);
  await completeReplay(page, daemon, 'previous-session');
  await expect(panes).toHaveCount(2);
  for (const pane of await panes.all()) {
    await expectApprovalCommandHidden(page, pane);
    for (const [query, description] of [
      ['/diff', 'Compare project snapshots'],
      ['/log', 'Project log'],
      ['/skills ', 'Compare project snapshots'],
    ]) {
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.type(query);
      await expect(
        page.locator(slashOptions).filter({ hasText: description }),
      ).toBeVisible();
    }
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await pane.locator(modeButton).click();
    await expect(page.locator(menuOptions)).toHaveCount(2);
    await expect(page.locator(menuOptions).nth(0)).toContainText('(default)');
    await expect(page.locator(menuOptions).nth(1)).toContainText(
      'Auto (automatic approval)',
    );
    await page.keyboard.press('Escape');
  }
});

test('hides the approval command in the main composer, help and side tasks @smoke', async ({
  page,
}, info) => {
  const daemon = await openShell(page, info, {
    host: [],
    hidden: ['approval-mode'],
    sideTask: true,
  });
  await expectApprovalCommandHidden(page, page.locator('body'));
  await expectApprovalCommandInHelp(page, 0);
  await submitLocalCommand(page, '/btw side Check fixture behavior');
  await completeReplay(page, daemon, 'previous-session');
  await expectApprovalCommandHidden(page, page.getByTestId('chat-pane'));
});

test('host allowlist applies to an actual side-task panel', async ({
  page,
}, info) => {
  const daemon = await openShell(page, info, {
    host: ['default', 'auto'],
    sideTask: true,
  });
  await submitLocalCommand(page, '/btw side Check fixture behavior');
  await completeReplay(page, daemon, 'previous-session');
  const sideTask = page.getByTestId('chat-pane');
  await expect(sideTask).toHaveCount(1);
  await sideTask.locator(modeButton).click();
  await expect(page.locator(menuOptions)).toHaveCount(2);
  await expect(page.locator(menuOptions).nth(0)).toContainText('(default)');
  await expect(page.locator(menuOptions).nth(1)).toContainText(
    'Auto (automatic approval)',
  );
});

for (const split of [false, true]) {
  test(`secondary workspace reads its scoped settings route in ${split ? 'split' : 'main'} view`, async ({
    page,
  }, info) => {
    const primary = '/tmp/approval-primary';
    const secondary = '/tmp/approval-secondary';
    const scenario = createWebShellDaemonScenario({
      workspaceCwd: secondary,
      capabilities: {
        workspaceCwd: primary,
        workspaces: [
          { id: 'primary', cwd: primary, primary: true, trusted: true },
          { id: 'secondary', cwd: secondary, primary: false, trusted: true },
        ],
      },
    });
    scenario.capabilities.features.push('workspace_qualified_rest_core');
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(info.project.use.baseURL),
    });
    const scopedPath = `/workspaces/${encodeURIComponent(secondary)}/settings`;
    let scopedReads = 0;
    await page.route('**/*', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/workspace/settings' || path === scopedPath) {
        if (path === scopedPath) scopedReads++;
        // The routes answer differently on purpose: any code path applying
        // the wrong workspace's read renders (default)/(yolo) and fails.
        const effective = path === scopedPath ? ['auto'] : ['default', 'yolo'];
        await route.fulfill({
          json: {
            v: 1,
            settings: [
              {
                key: 'ui.allowedApprovalModes',
                type: 'array',
                label: 'Modes',
                category: 'UI',
                requiresRestart: false,
                values: { effective },
              },
            ],
          },
        });
      } else await route.fallback();
    });
    const params = new URLSearchParams({
      sessionId: scenario.sessionId,
      workspaceCwd: secondary,
    });
    if (split) params.set('split', `${scenario.sessionId},previous-session`);
    await page.goto(`/e2e/approval-mode-harness.html?${params}`);
    if (!split)
      await page.getByRole('button', { name: /^E2E Harness Session/ }).click();
    await completeReplay(page, daemon, scenario.sessionId);
    if (split) await completeReplay(page, daemon, 'previous-session');
    await expect.poll(() => scopedReads).toBeGreaterThan(0);
    if (split) {
      const pane = page.getByTestId('chat-pane').first();
      await pane.locator(modeButton).click();
      await expect(page.locator(menuOptions)).toHaveCount(1);
      await expect(page.locator(menuOptions)).toContainText(
        'Auto (automatic approval)',
      );
    } else {
      await expectChoices(page, ['auto']);
      await expectCycle(page, daemon, ['auto']);
    }
  });
}
