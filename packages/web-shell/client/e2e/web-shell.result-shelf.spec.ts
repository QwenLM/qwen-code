import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { expect, test, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  sessionUpdateEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const sql =
  "-- masked ***\nSELECT '***', $1 FROM `sales` WHERE qty >= 10 AND qty <> 11";
function query(id: number, eventId = id) {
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
    eventId,
  );
}

for (const mobile of [false, true]) {
  test.describe(mobile ? 'touch' : 'desktop', () => {
    test.use({
      viewport: { width: mobile ? 390 : 1280, height: 844 },
      hasTouch: mobile,
      isMobile: mobile,
    });
    async function openSession(
      page: Page,
      baseURL: string,
      events: DaemonEvent[],
    ) {
      const scenario = createWebShellDaemonScenario({
        events: [
          ...events,
          turnCompleteEvent('done', { id: events.length + 1 }),
        ],
      });
      const daemon = await installMockDaemon(page, scenario, { baseURL });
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
      return daemon;
    }

    for (const laterTurns of [0, 120]) {
      test(`jumps into a tall folded tool group with ${laterTurns} later turns`, async ({
        page,
        baseURL,
      }, info) => {
        const events: DaemonEvent[] = Array.from({ length: 24 }, (_, i) =>
          toolCallEvent(`lookup-${i}`, 'Lookup', {}, { id: i + 1 }),
        );
        events.push(query(1, events.length + 1));
        // A long transcript mounts the group only after the jump starts.
        for (let i = 0; i < laterTurns; i++) {
          const id = events.length + 1;
          events.push(
            turnCompleteEvent(`turn-${i}`, { id }),
            userTextEvent(`next ${i}`, { id: id + 1 }),
            assistantTextEvent(`reply ${i}`, { id: id + 2 }),
          );
        }
        await openSession(page, baseURL!, events);
        const summary = page
          .locator('summary')
          .filter({ hasText: 'Analysis history · 1' });
        await summary.click();
        await page.getByRole('button', { name: /Jump to result #1/ }).click();
        await expect(summary).toBeFocused();
        const sqlTab = page.getByRole('button', { name: 'SQL', exact: true });
        await expect(sqlTab).toBeInViewport({ ratio: 1 });
        await page.screenshot({ path: info.outputPath('jump.png') });
      });
    }

    test('restores the open comparison after a same-session reconnect', async ({
      page,
      baseURL,
    }) => {
      const daemon = await openSession(page, baseURL!, [query(1), query(2)]);
      const summary = page.locator('[data-web-shell-result-shelf] summary');
      await summary.click();
      await page.getByRole('button', { name: 'Session results' }).click();
      const shelf = page.getByRole('region', { name: 'Session results' });
      await shelf
        .getByRole('button', { name: 'Pin #2 sales', exact: true })
        .click();
      await shelf.getByRole('textbox').first().fill('latest');
      await shelf.getByRole('checkbox').first().check();
      await shelf.getByRole('checkbox').last().check();
      const choices = shelf.getByRole('combobox');
      await choices.nth(0).selectOption('0');
      await choices.nth(1).selectOption('0');
      await choices.nth(2).selectOption('1');
      await expect(shelf.getByRole('status')).toContainText('Changed: 1');

      const { sessionId } = await daemon.sse.waitForConnection();
      await daemon.sse.error('lost connection');
      await daemon.sse.waitForConnection(sessionId);
      await expect(summary).toHaveCount(0);
      await expect(shelf).toHaveCount(0);
      await daemon.sendEvent(
        replayCompleteEvent({ sessionId, replayedCount: 0 }),
      );

      await expect(summary).toHaveText('Session results · 2');
      await expect(
        shelf.getByRole('button', { name: 'Unpin #2 latest', exact: true }),
      ).toBeVisible();
      await expect(choices.nth(2)).toHaveValue('1');
      await expect(shelf.getByRole('status')).toContainText('Changed: 1');
    });

    if (mobile) {
      test('clears the blocked SQL message when focus returns to the editor', async ({
        page,
        baseURL,
      }) => {
        await openSession(page, baseURL!, [query(1), query(2)]);
        const editor = page.locator('textarea[data-web-shell-composer-editor]');
        await editor.tap();
        await page.keyboard.insertText('/help');
        await page.keyboard.press('Escape');
        await page.locator('[data-web-shell-result-shelf] summary').tap();
        await page.getByRole('button', { name: /Jump to result #1/ }).tap();
        await page.getByRole('button', { name: 'SQL', exact: true }).tap();
        const draft = page.getByRole('button', {
          name: 'Draft explanation request',
        });
        await draft.tap();
        const warning = page.getByText(
          'Switch to a message draft to draft a SQL request.',
        );
        await expect(warning).toBeVisible();
        await expect(draft).toBeFocused();
        await expect(editor).toHaveValue('/help');
        await editor.tap();
        await expect(warning).toBeHidden();
      });

      test('keeps history and pin controls clear of active tasks', async ({
        page,
        baseURL,
      }, info) => {
        await page.setViewportSize({ width: 320, height: 844 });
        const plan = {
          todos: [
            { id: 'one', content: 'Query', status: 'in_progress' },
            { id: 'two', content: 'Compare', status: 'pending' },
          ],
        };
        await openSession(page, baseURL!, [
          query(1),
          query(2),
          toolCallEvent('plan', 'todo_write', plan, { id: 3, rawOutput: plan }),
        ]);
        const tasks = page.getByRole('region', { name: 'Current tasks' });
        await expect(tasks).toBeVisible();
        const summary = page
          .locator('summary')
          .filter({ hasText: 'Analysis history · 2' });
        await summary.tap();
        await page.setViewportSize({ width: 360, height: 844 });
        await page.getByRole('button', { name: 'Session results' }).tap();
        await page.screenshot({ path: info.outputPath('tasks.png') });
        const pin = page.getByRole('button', {
          name: 'Pin #2 sales',
          exact: true,
        });
        await pin.tap();
        const unpin = page.getByRole('button', {
          name: 'Unpin #2 sales',
          exact: true,
        });
        await expect(unpin).toBeVisible();
        await page.setViewportSize({ width: 640, height: 360 });
        await unpin.tap();
        await expect(pin).toBeVisible();
      });
    }

    test('SQL shelf compares explicit keys, jumps and appends only on request', async ({
      page,
      baseURL,
    }, info) => {
      const daemon = await openSession(page, baseURL!, [query(1), query(2)]);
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
