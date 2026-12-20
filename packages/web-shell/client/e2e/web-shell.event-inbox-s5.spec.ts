/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  userTextEvent,
} from './utils/mockDaemon';

for (const mode of ['retry', 'switch', 'wrong workspace']) {
  const switchModel = mode !== 'retry';
  test(`inbox keeps related errors separate and retries only the selected child (${mode}) @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1360, height: 860 });
    const workspaceCwd = '/tmp/inbox/project';
    const sessionId = 'child';
    const promptId = 'failed-turn';
    const sessions = ['parent', 'child'].map((id, index) => ({
      sessionId: id,
      displayName: id,
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: false,
      hasTurnError: true,
      updatedAt: '2026-12-14T10:04:00.000Z',
      parentSessionId: index ? 'parent' : undefined,
      prs: [
        {
          number: 42,
          url: index
            ? 'https://github.com/org/repo/pull/42'
            : 'https://github.com/ORG/Repo/pull/42/?q=x',
          state: 'open' as const,
        },
      ],
    }));
    const scenario = createWebShellDaemonScenario({
      workspaceCwd,
      sessionId: 'parent',
      sessions,
      capabilities: {
        features: [
          'session_events',
          'session_source_metadata',
          'workspace_session_live_state',
          'workspace_session_metadata',
          'session_transcript_pagination',
        ],
      },
      branch: {
        sessionId,
        displayName: sessionId,
        clientId: 'child-client',
        events: [
          userTextEvent('child request', { id: 1, sessionId, promptId }),
          {
            id: 2,
            v: 1,
            type: 'turn_error',
            data: { sessionId, promptId, message: 'HTTP 429', code: '429' },
          },
        ],
      },
    });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.route('**/session/child/status', (route) =>
      route.fulfill({
        json: {
          ...sessions[1],
          workspaceCwd: mode === 'wrong workspace' ? '/other' : workspaceCwd,
          pendingPromptCount: 0,
          activeWorkState: 'idle',
        },
      }),
    );
    const sends: string[] = [];
    const modelChanges: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/model'))
        modelChanges.push(request.url());
      if (
        request.method() === 'POST' &&
        /\/session\/[^/]+\/prompt$/.test(request.url())
      )
        sends.push(request.url());
    });
    await page.goto('/event-inbox');
    const cards = page.getByTestId('event-inbox-card');
    await expect(cards).toHaveCount(2);
    const child = page.locator('[data-event-kind="sub_session_failed"]');
    await child.click();
    const side = page.getByTestId('event-inbox-side-pane');
    await expect(side).toHaveAttribute('data-session-id', 'child');
    await expect(cards.getByTestId('inbox-pr-count')).toHaveCount(2);
    await expect(child.getByTestId('inbox-parent')).toBeVisible();
    await expect(side.getByTestId('inbox-parent')).toBeVisible();
    const retry = side.getByTestId('inbox-retry');
    await expect(retry).toBeVisible();
    expect(sends).toEqual([]);
    page.once('dialog', (dialog) => dialog.dismiss());
    await retry.click();
    expect(sends).toEqual([]);
    page.on('dialog', (dialog) => dialog.accept());
    if (mode === 'wrong workspace') {
      await side
        .getByRole('button', { name: 'Switch model and retry' })
        .click();
      await page.getByRole('menuitem', { name: /Qwen Test Alt/ }).click();
      await expect(
        side
          .getByRole('alert')
          .filter({ hasText: /Model changes are temporarily unavailable/ }),
      ).toBeVisible();
      expect(modelChanges).toEqual([]);
      expect(sends).toEqual([]);
      return;
    }
    const sent = page.waitForRequest((request) =>
      request.url().endsWith('/session/child/prompt'),
    );
    if (switchModel) {
      const switched = page.waitForRequest('**/session/*/model');
      await side
        .getByRole('button', { name: 'Switch model and retry' })
        .click();
      await page.getByRole('menuitem', { name: /Qwen Test Alt/ }).click();
      expect((await switched).url()).toMatch(/\/session\/child\/model$/);
      expect((await switched).postDataJSON()).toMatchObject({
        modelId: 'qwen-test-alt',
        _meta: { 'qwen.session.modelPersistDefault': false },
      });
    } else await retry.click();
    expect((await sent).postDataJSON()).toMatchObject({
      retry: true,
      prompt: [{ type: 'text', text: 'child request' }],
    });
    expect(sends).toHaveLength(1);
    await (switchModel ? side : child).getByTestId('inbox-parent').click();
    await expect(page).toHaveURL(/\/parent$/);
    expect(modelChanges).toHaveLength(switchModel ? 1 : 0);
    expect(sends).toHaveLength(1);
  });
}
