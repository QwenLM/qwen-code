import { expect, test } from './utils/test';
import {
  mockManagedRightPanelRoutes,
  openManagedSession,
  RP_SESSION_2,
} from './utils/managedRightPanel';
import type { JavaAgentSession } from '../components/managed/java-managed-agent-client';

test('managed context usage opens in the shared drawer on mobile @smoke', async ({
  page,
}, testInfo) => {
  await mockManagedRightPanelRoutes(page);
  await page.route('**/sessions/get', (route) => {
    const body = route.request().postDataJSON();
    return route.fulfill({
      json: {
        sessionId: body.sessionId,
        title: 'Second conversation',
        agentId: 'qwen-code',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
        lastSequence: 0,
        modelContext: { inputTokens: 60_000, contextWindowSize: 200_000 },
        capabilities: {
          actions: false,
          artifacts: false,
          tasks: false,
          workspaceTurns: false,
          inputAttachments: false,
          diagnostics: true,
        },
      } as JavaAgentSession,
    });
  });
  await page.route('**/session-context-usage/query', (route) => {
    const body = route.request().postDataJSON();
    return route.fulfill({
      json: {
        schemaVersion: 1,
        sessionId: body.sessionId,
        readRevision: '12',
        availability: 'available',
        coverageReasons: [],
        sourceSequence: '10',
        stale: false,
        staleReasons: [],
        estimated: true,
        context: {
          version: 1,
          attemptId: 'attempt',
          turnId: 'turn',
          model: 'model-a',
          observedAt: 1_700_000_000_000,
          inputTokens: 60_000,
          cachedTokens: 12_000,
          contextWindowSize: 200_000,
          breakdown: {
            systemPrompt: 100,
            builtinTools: 20,
            mcpTools: 10,
            instructionFiles: 30,
            memoryFiles: 5,
            skills: 5,
            startupContext: 0,
            messages: 200,
          },
          thresholds: null,
          details: [
            { category: 'builtinTools', name: 'read_file', tokens: 20 },
          ],
          attributionComplete: true,
          detailsTruncated: false,
        },
      },
    });
  });
  const errors = await openManagedSession(page, RP_SESSION_2);
  // Stock Playwright WebKit reports maxTouchPoints 0 and tap on the ring
  // never lands (<html> intercepts pointer events); click exercises the
  // same opener path on every mobile project.
  await page.locator('[data-web-shell-context-usage]').click();
  const popover = page.locator('[data-web-shell-context-popover]');
  await expect(popover).toBeVisible();
  await popover
    .getByRole('button', { name: 'View details', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Right panel' });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('tab', { name: 'Context Usage' }),
  ).toBeVisible();
  await expect(dialog).toContainText('30.0%');
  await expect(dialog).toContainText('Categories are local estimates');
  await page.screenshot({
    path: testInfo.outputPath('context-panel-drawer-mobile.png'),
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});
