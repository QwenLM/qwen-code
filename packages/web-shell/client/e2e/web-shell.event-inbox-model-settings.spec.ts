/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Locator, Page, TestInfo } from '@playwright/test';
import { expect, test } from './utils/test';
import { openSidebarSettings } from './utils/sidebar';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/event-inbox-e2e/project';

const baseSettings = {
  mode: 'off' as const,
  workspaceIds: ['project'],
  instructions: '',
  session: {
    strategy: 'prefer_existing' as const,
    allowCreate: false,
    useWorktree: true,
    archive: 'never' as const,
    archiveDelayMinutes: 30,
  },
  limits: {
    maxConcurrentTasks: 3,
    maxTasksPerWorkspace: 2,
    maxConcurrentDecisions: 2,
    maxModelCallsPerHour: 60,
    maxNewSessionsPerDay: 10,
    maxAttemptsPerCase: 2,
  },
  knowledge: [],
  policies: [],
};

function baseSessions() {
  return [
    {
      sessionId: 'idle-session',
      displayName: 'Baseline chat',
      hasActivePrompt: false,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-28T10:00:00.000Z',
      branch: { name: 'main', baseBranch: 'main' },
    },
  ];
}

async function setupInbox(
  page: Page,
  testInfo: TestInfo,
  {
    width,
    height,
    displayName,
    failCasesAfterSave = false,
    dropSaveResponse,
    holdSave,
  }: {
    width: number;
    height: number;
    displayName?: string;
    failCasesAfterSave?: boolean;
    dropSaveResponse?: boolean;
    holdSave?: Promise<void>;
  },
) {
  await page.setViewportSize({ width, height });
  await installMockDaemon(
    page,
    createWebShellDaemonScenario({
      workspaceCwd,
      sessionId: 'idle-session',
      sessions: baseSessions(),
      capabilities: {
        features: [
          'session_events',
          'session_source_metadata',
          'workspace_session_live_state',
          'session_archive',
          'workspace_session_metadata',
        ],
        workspaces: [
          {
            id: 'project',
            cwd: workspaceCwd,
            displayName,
            trusted: true,
            primary: true,
          },
        ],
      },
    }),
    { baseURL: String(testInfo.project.use.baseURL) },
  );

  let revision = 1;
  let patches = 0;
  let failCases = failCasesAfterSave;
  let saved = structuredClone(baseSettings);
  let patchFinished!: () => void;
  const patchDone = new Promise<void>((resolve) => {
    patchFinished = resolve;
  });
  const view = () => ({
    revision,
    settings: saved,
    workspaceIds: ['project'],
    modelServiceIds: ['model1', 'model2'],
  });

  await page.route('**/daemon/inbox/agent', (route) =>
    route.fulfill({
      json: {
        models: [
          { id: 'model1', label: 'Model 1' },
          { id: 'model2', label: 'Model 2' },
        ],
        messages: [],
      },
    }),
  );
  await page.route('**/daemon/inbox/agent/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const sub = url.pathname.replace(/^.*\/daemon\/inbox\/agent/, '');
    const method = request.method();
    if (sub === '/settings' && method === 'GET') {
      return route.fulfill({ json: view() });
    }
    if (sub === '/settings' && method === 'PATCH') {
      try {
        if (holdSave) await holdSave;
        const payload = request.postDataJSON() as {
          settings: typeof baseSettings;
        };
        saved = structuredClone(payload.settings);
        revision += 1;
        patches += 1;
        if (dropSaveResponse) return await route.abort('connectionreset');
        return await route.fulfill({ json: view() });
      } catch {
        return;
      } finally {
        patchFinished();
      }
    }
    if (sub === '/status' && method === 'GET') {
      return route.fulfill({
        json: {
          mode: saved.mode,
          queued: 0,
          running: 0,
          callsLastHour: 0,
          createdLastDay: 0,
        },
      });
    }
    if (sub === '/cases' && method === 'GET') {
      if (failCases && patches > 0) {
        return route.fulfill({ status: 503, json: {} });
      }
      return route.fulfill({ json: { items: [] } });
    }
    if (sub === '/learning/proposals' && method === 'GET') {
      return route.fulfill({ json: { items: [] } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  return {
    patchCount: () => patches,
    patchDone,
    setFailCases: (value: boolean) => {
      failCases = value;
    },
  };
}

async function openModelSettings(page: Page) {
  await page.goto('/event-inbox');
  await page.getByTestId('event-inbox-workbench').waitFor({
    state: 'visible',
  });
  await page
    .getByRole('button', { name: 'Smart processing settings', exact: true })
    .click();
  await expect(
    page.getByTestId('inbox-scheduler-settings-panel'),
  ).toBeVisible();
}

async function dirtySettings(page: Page) {
  await page
    .getByRole('tab', { name: 'Project access and instructions' })
    .click();
  await page
    .getByRole('textbox', { name: 'Instructions', exact: true })
    .fill('edited');
}

test('retries a temporary settings failure only on request @smoke', async ({
  page,
}, testInfo) => {
  const inbox = await setupInbox(page, testInfo, { width: 390, height: 844 });
  await openModelSettings(page);
  await dirtySettings(page);
  let attempts = 0;
  await page.route('**/daemon/inbox/agent/settings', (route) => {
    if (route.request().method() === 'PATCH' && ++attempts === 1) {
      return route.fulfill({ status: 503, json: {} });
    }
    return route.fallback();
  });
  const save = page.getByRole('button', { name: 'Save settings', exact: true });
  await save.click();
  await expect(
    page.getByText(/Service temporarily unavailable\. Your draft/),
  ).toBeVisible();
  await expect(
    page.getByRole('textbox', { name: 'Instructions', exact: true }),
  ).toHaveValue('edited');
  expect(attempts).toBe(1);
  await save.click();
  await inbox.patchDone;
  await expect(page.getByText('Settings saved', { exact: true })).toBeVisible();
  expect(attempts).toBe(2);
  expect(inbox.patchCount()).toBe(1);
});

test('discarding a draft after a lost save response keeps the mode unconfirmed until refresh @smoke', async ({
  page,
}, testInfo) => {
  const inbox = await setupInbox(page, testInfo, {
    width: 390,
    height: 844,
    dropSaveResponse: true,
  });
  await openModelSettings(page);
  await chooseModel(page, 'Decision model', 'Model 1');
  await page.getByRole('radio', { name: 'Automatic within grants' }).click();
  await page
    .getByRole('button', { name: 'Save settings', exact: true })
    .click();
  const warning = page.getByText(/Save not confirmed/);
  await expect(warning).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(warning).toBeVisible();
  const status = page.getByTestId('inbox-scheduler-status');
  await expect(status).toContainText('Last confirmed mode: Off');
  await expect(page.getByText('Saved mode', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(status).toContainText('Automatic within grants');
  await expect(warning).toHaveCount(0);
  expect(inbox.patchCount()).toBe(1);
});

for (const target of ['General', 'Model']) {
  test(`Manage models opens ${target} via ${target === 'General' ? 'cancel then sidebar' : 'confirmation'} @smoke`, async ({
    page,
  }, testInfo) => {
    await setupInbox(page, testInfo, { width: 1360, height: 900 });
    await page.route('**/workspace/settings', (route) =>
      route.fulfill({
        json: {
          settings: [
            {
              key: 'general.enableAutoUpdate',
              type: 'boolean',
              label: 'Enable Auto Update',
              category: 'General',
              requiresRestart: false,
              default: true,
              values: { effective: true },
            },
          ],
        },
      }),
    );
    await page.route('**/daemon/inbox/agent/settings', (route) =>
      route.fulfill({
        json: {
          revision: 1,
          settings: baseSettings,
          workspaceIds: ['project'],
          modelServiceIds: [],
        },
      }),
    );
    await openModelSettings(page);
    const simulate = page.getByRole('radio', { name: 'Simulate only' });
    await simulate.click();
    const manage = page.getByRole('button', { name: 'Manage models' });
    if (target === 'General') {
      page.once('dialog', (dialog) => dialog.dismiss());
      await manage.click();
      await expect(simulate).toBeChecked();
      page.once('dialog', (dialog) => dialog.accept());
      await openSidebarSettings(page);
    } else {
      page.once('dialog', (dialog) => dialog.accept());
      await manage.click();
    }
    await expect(
      page
        .getByRole('navigation', { name: 'Settings' })
        .locator('button[aria-current="page"]'),
    ).toContainText(target);
  });
}

async function chooseModel(page: Page, label: string, option: string) {
  await page.getByRole('button', { name: label, exact: true }).click();
  await page.getByRole('option').filter({ hasText: option }).click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

async function expectFocusAboveActions(control: Locator) {
  await expect(control).toBeFocused();
  const { bottom, actionsTop, hit } = await control.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const actions = document.querySelector('[data-inbox-settings-actions]')!;
    return {
      bottom: el.closest('label')!.getBoundingClientRect().bottom,
      actionsTop: actions.getBoundingClientRect().top,
      hit: el.contains(
        document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        ),
      ),
    };
  });
  expect(bottom).toBeLessThanOrEqual(actionsTop);
  expect(hit).toBe(true);
}

test('keeps the selected mode visible when model validation grows the action bar @smoke', async ({
  page,
}, testInfo) => {
  await setupInbox(page, testInfo, { width: 320, height: 700 });
  await openModelSettings(page);
  const observe = page.getByRole('radio', { name: 'Simulate only' });
  await observe.click();
  await expect(observe).toBeChecked();
  await expect(
    page.getByRole('button', { name: /Go to first error/ }),
  ).toBeVisible();
  await expectFocusAboveActions(observe);
});

test('keeps the template project above a wrapped action bar @smoke', async ({
  page,
}, testInfo) => {
  await setupInbox(page, testInfo, {
    width: 320,
    height: 600,
    displayName: 'project-'.repeat(23),
  });
  await page.addInitScript(() =>
    localStorage.setItem('qwen-code-web-shell-language', 'ru'),
  );
  await page.goto('/event-inbox');
  await page.getByRole('button', { name: 'Настройки умной обработки' }).click();
  await page.getByRole('tab', { name: 'Политики' }).click();
  await page.getByRole('button', { name: 'Проверить сбой CI в PR' }).click();
  const project = page.getByRole('checkbox', { name: /project/ });
  await expect(project).not.toBeChecked();
  await expectFocusAboveActions(project);
  await project.press('Space');
  await expect(project).toBeChecked();
  await expectFocusAboveActions(project);
});

test('Smart processing settings keeps Add knowledge under the pointer through mouseup @smoke', async ({
  page,
}, testInfo) => {
  await setupInbox(page, testInfo, { width: 320, height: 700 });
  await openModelSettings(page);
  await expect(page.getByTestId('inbox-scheduler-tab-learning')).toBeVisible();
  const panel = page.getByTestId('inbox-scheduler-settings-panel');
  await page.getByRole('tab', { name: 'Knowledge', exact: true }).click();
  const add = panel.getByRole('button', { name: 'Add knowledge' });
  const bar = panel.locator('[data-inbox-settings-actions]');
  const barTop = await bar.evaluate((el) => el.getBoundingClientRect().top);
  const bottom = await add.evaluate((el) => el.getBoundingClientRect().bottom);
  await panel.evaluate((el, offset) => {
    el.scrollTop += offset;
  }, bottom - barTop);
  const point = await add.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.bottom - 3 };
  });
  await page.mouse.click(point.x, point.y);
  await expect(panel.getByRole('group', { name: 'Knowledge 1' })).toBeVisible();
});

for (const viewport of [
  { width: 320, height: 700 },
  { width: 390, height: 740 },
]) {
  test(`Smart processing settings keyboard focus stays clear of the action bar at ${viewport.width}x${viewport.height} @smoke`, async ({
    page,
    browserName,
  }, testInfo) => {
    await setupInbox(page, testInfo, viewport);
    await openModelSettings(page);
    const scroll = page.getByTestId('inbox-scheduler-settings-panel');
    const actions = scroll.locator('[data-inbox-settings-actions]');
    await expect(actions).toBeVisible();

    const advance = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
    await chooseModel(page, 'Decision model', 'Model 2');
    async function describeActive() {
      return page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        if (!active) return null;
        const actionsElement = document.querySelector(
          '[data-inbox-settings-actions]',
        );
        const panel = document.querySelector(
          '[data-testid="inbox-scheduler-settings-panel"]',
        );
        if (!actionsElement || !panel) return null;
        const rect = active.getBoundingClientRect();
        const actionsRect = actionsElement.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return {
          label:
            active === document.body
              ? 'BODY'
              : active.getAttribute('aria-label') ||
                active.textContent?.trim() ||
                active.tagName,
          tag: active.tagName,
          role: active.getAttribute('role'),
          inActions: actionsElement.contains(active),
          inPanel: panel.contains(active),
          intersectsActions: !(
            rect.right <= actionsRect.left ||
            rect.left >= actionsRect.right ||
            rect.bottom <= actionsRect.top ||
            rect.top >= actionsRect.bottom
          ),
          hitSelf: hit === active || active.contains(hit),
          visible:
            rect.width > 0 &&
            rect.height > 0 &&
            rect.top >= -1 &&
            rect.bottom <= window.innerHeight + 1,
        };
      });
    }
    async function checkTab(
      tab: string,
      expectedButtons: string[],
      expectScroll = false,
    ) {
      const trigger = page.getByRole('tab', { name: tab, exact: true });
      await trigger.click();
      await trigger.focus();
      const start = await describeActive();
      expect(start).not.toBeNull();
      expect(start?.inPanel).toBe(true);
      expect(start?.intersectsActions).toBe(false);
      expect(start?.hitSelf).toBe(true);
      expect(start?.visible).toBe(true);
      const focusedButtons: string[] = [];
      let reachedActions = false;
      for (let step = 0; step < 100; step += 1) {
        await page.keyboard.press(advance);
        const focus = await describeActive();
        expect(focus).not.toBeNull();
        if (!focus) break;
        if (focus.inActions) {
          expect(focus.hitSelf).toBe(true);
          expect(focus.visible).toBe(true);
          reachedActions = true;
          break;
        }
        if (!focus.inPanel) break;
        if (focus.role === 'tabpanel') continue;
        expect(focus.intersectsActions, JSON.stringify(focus)).toBe(false);
        expect(focus.hitSelf, JSON.stringify(focus)).toBe(true);
        expect(focus.visible, JSON.stringify(focus)).toBe(true);
        if (focus.tag === 'BUTTON') focusedButtons.push(focus.label);
      }
      expect(reachedActions).toBe(true);
      for (const button of expectedButtons) {
        expect(focusedButtons).toContain(button);
      }
      if (expectScroll) {
        expect(
          await scroll.evaluate((element) => element.scrollTop),
        ).toBeGreaterThan(0);
      }
    }
    await checkTab('Models', []);
    await checkTab('Knowledge', ['Add knowledge']);
    await page.getByRole('tab', { name: 'Policies', exact: true }).click();
    await page.getByRole('button', { name: 'Add policy' }).click();
    const attention = page.getByRole('checkbox', { name: 'PR attention' });
    const ci = page.getByRole('checkbox', { name: 'Failing CI' });
    await expect(ci).toHaveCount(0);
    await attention.press('Space');
    await ci.check();
    await attention.uncheck();
    await expect(ci).toBeChecked();
    await expect(
      page.getByText('Select PR attention or clear the PR signals.'),
    ).toBeVisible();
    await ci.press('Space');
    await expect(ci).toHaveCount(0);
    await expect(
      page.getByRole('group', { name: 'Event kinds' }),
    ).toBeFocused();
    await checkTab(
      'Policies',
      ['Investigate failing PR CI', 'Add policy'],
      true,
    );
    await page
      .getByRole('button', { name: 'Investigate failing PR CI' })
      .click();
    const templatePolicy = page.getByRole('group', { name: 'Policy 2' });
    const templateProject = templatePolicy.getByRole('checkbox', {
      name: 'project · Current project',
    });
    await expect(templateProject).toBeFocused();
    await expect(templateProject).not.toBeChecked();
    await expect(
      templatePolicy.getByRole('textbox', { name: 'Policy ID' }),
    ).toBeHidden();
    await templateProject.press('Space');
    await expect(
      templatePolicy.getByText(
        'Disabled · project · Current project · PR attention (Failing CI) · Simulate only · Dispatch playbook (Investigate PR CI)',
      ),
    ).toBeVisible();
  });
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test(`Smart processing settings restores focus after save so Escape returns to inbox at ${viewport.width}x${viewport.height} @smoke`, async ({
    page,
  }, testInfo) => {
    await setupInbox(page, testInfo, viewport);
    await openModelSettings(page);
    await dirtySettings(page);
    const save = page.getByRole('button', {
      name: 'Save settings',
      exact: true,
    });
    await save.focus();
    const patched = page.waitForResponse(
      (response) =>
        response.url().endsWith('/daemon/inbox/agent/settings') &&
        response.request().method() === 'PATCH' &&
        response.status() === 200,
    );
    await page.keyboard.press('Enter');
    await patched;
    await expect(
      page.getByText('Settings saved', { exact: true }),
    ).toBeVisible();
    const panel = page.getByTestId('inbox-scheduler-settings-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute('aria-label', /.+/);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document
              .querySelector('[data-testid="event-inbox-agent"]')
              ?.contains(document.activeElement) ?? false,
        ),
      )
      .toBe(true);
    const outline = await panel.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        style: style.outlineStyle,
        width: parseFloat(style.outlineWidth),
      };
    });
    expect(outline.style).not.toBe('none');
    expect(outline.width).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('event-inbox-agent')).toHaveCount(0);
    await expect(page).toHaveURL(/\/event-inbox$/);
    await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();
  });
}

test('Smart processing settings does not move a label control when clicking its text @smoke', async ({
  page,
}, testInfo) => {
  await setupInbox(page, testInfo, { width: 320, height: 700 });
  await openModelSettings(page);
  const panel = page.getByTestId('inbox-scheduler-settings-panel');
  const bar = panel.locator('[data-inbox-settings-actions]');
  await page.getByRole('tab', { name: 'Policies', exact: true }).click();
  await panel.getByRole('button', { name: 'Add policy' }).click();
  const policy = panel
    .locator('fieldset')
    .filter({ has: page.locator('legend', { hasText: 'Policy 1' }) })
    .first();
  const label = policy.locator('label').filter({ hasText: 'Enabled' }).first();
  const checkbox = label.getByRole('checkbox');
  await expect(checkbox).toHaveAttribute('aria-checked', 'false');
  const span = label.locator('span').first();
  const barTop = await bar.evaluate((el) => el.getBoundingClientRect().top);
  const box = await span.boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;
  await panel.evaluate(
    (el, offset) => {
      el.scrollTop += offset;
    },
    box.y + box.height - (barTop - 1),
  );
  const scrollTop = await panel.evaluate((el) => el.scrollTop);
  const point = await span.boundingBox();
  expect(point).not.toBeNull();
  if (!point) return;
  await page.mouse.click(point.x + point.width / 2, point.y + point.height / 2);
  await expect(checkbox).toHaveAttribute('aria-checked', 'true');
  expect(await panel.evaluate((el) => el.scrollTop)).toBe(scrollTop);
});

test('Smart processing settings keeps focus and Escape inside the agent while a save is pending @smoke', async ({
  page,
}, testInfo) => {
  let releaseSave!: () => void;
  const holdSave = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  const { patchDone } = await setupInbox(page, testInfo, {
    width: 390,
    height: 844,
    holdSave,
  });
  await openModelSettings(page);
  await dirtySettings(page);
  const save = page.getByRole('button', {
    name: 'Save settings',
    exact: true,
  });
  await save.focus();
  const patchRequest = page.waitForRequest(
    (request) =>
      request.url().endsWith('/daemon/inbox/agent/settings') &&
      request.method() === 'PATCH',
  );
  try {
    await page.keyboard.press('Enter');
    await patchRequest;
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="event-inbox-agent"]')
          ?.contains(document.activeElement) ?? false,
      undefined,
      { timeout: 500 },
    );
    page.once('dialog', (dialog) => dialog.accept());
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('event-inbox-agent')).toHaveCount(0);
    await expect(page).toHaveURL(/\/event-inbox$/);
  } finally {
    releaseSave();
  }
  await patchDone;
});

test('Smart processing settings keeps its save confirmation when refresh fails and clears it on edit @smoke', async ({
  page,
}, testInfo) => {
  const { patchCount } = await setupInbox(page, testInfo, {
    width: 320,
    height: 700,
    failCasesAfterSave: true,
  });
  await openModelSettings(page);
  await chooseModel(page, 'Decision model', 'Model 2');
  const scroll = page.getByTestId('inbox-scheduler-settings-panel');
  const refresh = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/daemon/inbox/agent/cases' &&
      response.status() === 503,
  );
  const save = scroll.getByRole('button', {
    name: 'Save settings',
    exact: true,
  });
  await save.click();
  await refresh;
  await expect(save).toBeDisabled();
  await expect(page.getByText('Settings saved', { exact: true })).toBeVisible();
  await expect(scroll).toBeFocused();
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(page.getByText('Request failed', { exact: false })).toHaveCount(
    0,
  );
  expect(patchCount()).toBe(1);
  await scroll.evaluate((element) => {
    element.scrollTop = 40;
  });
  const scrollTop = await scroll.evaluate((element) => element.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  await chooseModel(page, 'Decision model', 'Model 1');
  await expect(page.getByText('Settings saved', { exact: true })).toHaveCount(
    0,
  );
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(scrollTop);
  expect(patchCount()).toBe(1);
});

test('Smart processing settings shows one decision list retry across an off to assist save @smoke', async ({
  page,
}, testInfo) => {
  const { patchCount, setFailCases } = await setupInbox(page, testInfo, {
    width: 390,
    height: 844,
    failCasesAfterSave: true,
  });
  await page.goto('/event-inbox');
  await page.getByTestId('event-inbox-workbench').waitFor({
    state: 'visible',
  });
  await page.getByRole('button', { name: 'Inbox Agent', exact: true }).click();
  const header = page.getByTestId('inbox-scheduler-header');
  await expect(header).toBeVisible();
  await header.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(
    page.getByTestId('inbox-scheduler-settings-panel'),
  ).toBeVisible();
  const off = page.getByRole('radio', { name: 'Off', exact: true });
  await expect(off).toBeChecked();
  await off.focus();
  for (const name of ['Simulate only', 'Require confirmation']) {
    const next = page.getByRole('radio', { name });
    await page.keyboard.down('ArrowDown');
    await expect(next).toBeFocused();
    await page.keyboard.up('ArrowDown');
    await expect(next).toBeChecked();
  }
  await chooseModel(page, 'Decision model', 'Model 1');
  const patched = page.waitForResponse(
    (response) =>
      response.url().endsWith('/daemon/inbox/agent/settings') &&
      response.request().method() === 'PATCH' &&
      response.status() === 200,
  );
  await page
    .getByRole('button', { name: 'Save settings', exact: true })
    .click();
  await patched;
  await expect(page.getByTestId('event-inbox-scheduler-retry')).toBeVisible();
  await expect(
    page.getByTestId('event-inbox-scheduler-list-retry'),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Retry', exact: true }),
  ).toHaveCount(1);
  await expect(
    page.getByText("Couldn't load decisions.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Request failed', { exact: false })).toHaveCount(
    0,
  );
  setFailCases(false);
  await page.getByTestId('event-inbox-scheduler-retry').click();
  await expect(page.getByTestId('event-inbox-scheduler-retry')).toHaveCount(0);
  await expect(
    page.getByTestId('event-inbox-scheduler-list-retry'),
  ).toHaveCount(0);
  await expect(
    page.getByText("Couldn't load decisions.", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText('No cases in this view')).toBeVisible();
  expect(patchCount()).toBe(1);
});
