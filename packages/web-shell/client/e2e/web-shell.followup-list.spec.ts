/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

const long =
  'Explain the trade-offs of ' + 'long-filename-'.repeat(9) + 'end.ts';

async function openList(
  page: Page,
  info: TestInfo,
  options: { composer?: 'textarea' } = {},
) {
  const scenario = createWebShellDaemonScenario({ events: [] });
  const { sessionId } = scenario;
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.setViewportSize({ width: 360, height: 820 });
  const query = new URLSearchParams({ theme: 'dark', lang: 'en' });
  if (options.composer) query.set('composer', options.composer);
  await page.goto(`/session/${sessionId}?${query.toString()}`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 0 }));
  const editor = page.getByRole('textbox');
  await editor.fill('What next?');
  const response = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname.endsWith('/prompt') &&
      r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Send message' }).click();
  const { promptId } = await (await response).json();
  await expect(page.getByText('What next?', { exact: true })).toBeVisible();
  await daemon.sendEvent({
    id: 1,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Ready to compare.' },
        _meta: { promptId },
      },
    },
  });
  await expect(page.getByText('Ready to compare.')).toBeVisible();
  await daemon.sendEvent(turnCompleteEvent(promptId, { id: 2, sessionId }));
  await daemon.sendEvent({
    v: 1,
    type: 'followup_suggestion',
    data: {
      sessionId,
      promptId: `${sessionId}########1`,
      daemonPromptId: promptId,
      suggestion: '',
      suggestions: ['Compare costs', long],
    },
  });
  const group = page.locator('[data-web-shell-followup-chips]');
  await expect(group).toBeVisible();
  expect(daemon.promptRequests()).toHaveLength(1);
  const readDraft = () =>
    editor.evaluate((el) =>
      el instanceof HTMLTextAreaElement ? el.value : el.textContent,
    );
  return { group, daemon, editor, readDraft };
}

test('@smoke follow-up body fills an editable draft without sending', async ({
  page,
}, info) => {
  const { group, daemon, editor, readDraft } = await openList(page, info);
  await page.screenshot({ path: info.outputPath('list.png') });
  await group
    .getByRole('button', { name: 'Edit in composer: Compare costs' })
    .click();
  await expect(group).toHaveCount(0);
  await expect(editor).toBeFocused();
  await page.keyboard.type(' now');
  await expect.poll(readDraft).toBe('Compare costs now');
  expect(daemon.promptRequests()).toHaveLength(1);
});

test('@smoke expand and send a complete follow-up separately from the selected draft', async ({
  page,
}, info) => {
  const { group, daemon, editor, readDraft } = await openList(page, info);
  await editor.fill('keep this draft');
  await editor.selectText();
  const body = group.getByRole('button', { name: `Edit in composer: ${long}` });
  await body.click();
  await expect(group.getByRole('status')).toContainText('Draft kept');
  expect(await readDraft()).toBe('keep this draft');
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '22px';
  });
  const span = body.locator('span');
  await expect
    .poll(() => span.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(1);
  await group.getByRole('button', { name: 'Show full text' }).click();
  await expect
    .poll(() => span.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeLessThanOrEqual(1);
  for (const button of await group.getByRole('button').all()) {
    const box = await button.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(43.9);
    expect(box!.height).toBeGreaterThanOrEqual(43.9);
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(360.1);
  }
  await page.screenshot({ path: info.outputPath('expanded.png') });
  await group.getByRole('button', { name: `Send now: ${long}` }).press('Enter');
  await expect.poll(() => daemon.promptRequests().length).toBe(2);
  await expect(group).toHaveCount(0);
  expect(daemon.promptRequests()[1]?.body).toMatchObject({
    prompt: [{ type: 'text', text: long }],
  });
  expect(await readDraft()).toBe('keep this draft');
});

test('@smoke fold and restore the group then dismiss without sending', async ({
  page,
}, info) => {
  const { group, daemon } = await openList(page, info);
  const toggle = group.getByRole('button', { name: 'You might also ask' });
  await toggle.press('Space');
  await expect(group.getByRole('listitem')).toHaveCount(0);
  await toggle.press('Enter');
  await expect(group.getByRole('listitem')).toHaveCount(2);
  await group.getByRole('button', { name: 'Dismiss all' }).click();
  await expect(group).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(1);
});

test('@smoke touch textarea backend keeps drafts and fills without sending', async ({
  page,
}, info) => {
  const { group, daemon, editor, readDraft } = await openList(page, info, {
    composer: 'textarea',
  });
  await editor.fill('keep this draft');
  const body = group.getByRole('button', {
    name: 'Edit in composer: Compare costs',
  });
  await body.click();
  await expect(group.getByRole('status')).toContainText('Draft kept');
  expect(await readDraft()).toBe('keep this draft');
  expect(await group.count()).toBe(1);
  await editor.fill('');
  await editor.blur();
  await page.locator('[data-web-shell-mobile-collapse-composer]').click();
  await expect(editor).toBeHidden();
  await body.click();
  await expect(group).toHaveCount(0);
  await expect(editor).toBeVisible();
  await expect(editor).toBeFocused();
  expect(await readDraft()).toBe('Compare costs');
  expect(daemon.promptRequests()).toHaveLength(1);
});
