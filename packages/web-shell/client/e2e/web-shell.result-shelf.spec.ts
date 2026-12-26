import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  sessionUpdateEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

const sql = "-- masked ***\nSELECT '***'";
function query(id: number) {
  const text =
    'data-result/v1 ' +
    JSON.stringify({
      columns: [
        { name: 'id', type: 'int' },
        { name: 'qty', type: 'int' },
      ],
      rows:
        id === 1
          ? [
              [1, 10],
              [2, 20],
            ]
          : [
              [2, 20],
              [1, 30],
            ],
      resultId: 'shared',
      source: 'sales',
      truncated: false,
      ...(id === 1 ? { displaySql: sql } : {}),
    });
  return sessionUpdateEvent(
    {
      sessionUpdate: 'tool_call',
      toolCallId: `query-${id}`,
      toolName: `Query${id}`,
      title: `Query${id}`,
      kind: 'other',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
    },
    id,
  );
}
for (const mobile of [false, true]) {
  test.describe(mobile ? 'touch' : 'desktop', () => {
    test.use({
      viewport: { width: mobile ? 390 : 1280, height: 844 },
      hasTouch: mobile,
      isMobile: mobile,
    });
    test('SQL shelf compares explicit keys, jumps and appends only on request', async ({
      page,
      baseURL,
    }, info) => {
      const scenario = createWebShellDaemonScenario({
        events: [query(1), query(2), turnCompleteEvent('done', { id: 3 })],
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: baseURL!,
      });
      await page.goto(
        `/session/${scenario.sessionId}?lang=en&theme=${mobile ? 'dark' : 'light'}`,
      );
      await daemon.sse.waitForConnection(scenario.sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: scenario.sessionId,
          replayedCount: scenario.events.length,
        }),
      );
      const editor = page.locator(
        mobile
          ? 'textarea[data-web-shell-composer-editor]'
          : '[data-web-shell-composer-editor] .cm-content',
      );
      await editor.click();
      await page.keyboard.insertText('keep me');
      const summary = page
        .locator('summary')
        .filter({ hasText: 'Analysis history · 2' });
      if (mobile) await summary.tap();
      else await summary.press('Enter');
      const history = page.getByRole('region', { name: 'Analysis history' });
      await expect(history.locator('code')).toHaveJSProperty(
        'textContent',
        sql,
      );
      await expect(history.getByRole('button', { name: /Draft/ })).toHaveCount(
        0,
      );
      await history.getByRole('button', { name: 'Session results' }).click();
      const shelf = page.getByRole('region', { name: 'Session results' });
      await shelf.getByRole('checkbox').nth(0).check();
      await shelf.getByRole('checkbox').nth(1).check();
      const choices = shelf.getByRole('combobox');
      await choices.nth(0).selectOption('0');
      await expect(shelf.getByRole('status')).toHaveCount(0);
      await choices.nth(1).selectOption('0');
      await choices.nth(2).selectOption('1');
      await expect(shelf.getByRole('status')).toContainText(
        'Matched keys: 2 · Equal on mapped fields: 1 · Changed: 1',
      );
      await expect(shelf).toContainText('Join key: 1');
      await expect(shelf).toContainText('A · #2 qty (int): 10');
      await expect(shelf).toContainText('B · #2 qty (int): 30');
      await shelf.getByText('B · #2 qty (int): 30').scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath('compare.png') });
      await shelf.getByRole('button', { name: 'Analysis history' }).click();
      await history.getByRole('button', { name: /Jump to result #1/ }).click();
      await expect(history).not.toBeVisible();
      const sqlTab = page.getByRole('button', { name: 'SQL', exact: true });
      await expect(sqlTab).toBeInViewport();
      await sqlTab.click();
      await expect(
        page.getByRole('region', { name: 'SQL' }).locator('code'),
      ).toHaveJSProperty('textContent', sql);
      const checkDraft = async (expected: string) => {
        if (mobile) await expect(editor).toHaveValue(expected);
        else
          await expect
            .poll(() => editor.locator('.cm-line').allTextContents())
            .toEqual(expected.split('\n'));
      };
      await checkDraft('keep me');
      await page.screenshot({ path: info.outputPath('sql.png') });
      let expected = 'keep me';
      for (const [label, prompt] of [
        [
          'Draft explanation request',
          'Explain the following SQL without executing it:',
        ],
        [
          'Draft change request',
          'Suggest changes to the following SQL without executing it. Ask me what to change first:',
        ],
      ]) {
        const button = page.getByRole('button', { name: label });
        if (mobile) await button.tap();
        else await button.click();
        await expect(editor).toBeFocused();
        expected += `\n${prompt}\n\n${sql}`;
        await checkDraft(expected);
      }
      expect(daemon.promptRequests()).toHaveLength(0);
      expect(daemon.modelRequests()).toHaveLength(0);
    });
  });
}
