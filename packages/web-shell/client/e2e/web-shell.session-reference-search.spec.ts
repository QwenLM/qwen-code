import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const local = {
  sessionId: '3ad31930-72d5-4748-86db-8c1134848428',
  displayName: 'Checkout investigation',
  workspaceCwd: '/projects/store',
  lastUserPromptAt: '2026-12-01T10:00:00Z',
};
const foreign = {
  ...local,
  sessionId: 'b88bfdc9-a7b9-4529-93b1-0df5bd96ca2a',
  workspaceCwd: '/projects/payments',
};

function frame(event: string, data: object = {}) {
  return `event: ${event}\ndata: ${JSON.stringify({ v: 1, ...data })}\n\n`;
}

for (const entry of ['mention', 'click', 'tap'] as const) {
  test.describe(entry, () => {
    const touch = entry === 'tap';
    const addMenu = entry !== 'mention';
    test.use({
      hasTouch: touch,
      viewport: touch
        ? { width: 390, height: 844 }
        : { width: entry === 'click' ? 800 : 1280, height: 820 },
    });

    test('searches other workspaces and sends the selected session UUID', async ({
      page,
      baseURL,
    }, info) => {
      const scenario = createWebShellDaemonScenario({
        workspaceCwd: local.workspaceCwd,
        displayName: 'Release review',
      });
      scenario.sessions.push(local);
      scenario.capabilities.features.push(
        'session_references',
        'session_search_stream',
        'workspace_qualified_rest_core',
      );
      const workspaces = [local, foreign].map(({ workspaceCwd }, i) => ({
        id: i === 0 ? 'store' : 'payments',
        cwd: workspaceCwd,
        displayName: i === 0 ? 'Storefront' : 'Payments',
        trusted: true,
        primary: i === 0,
        crossWorkspaceSessionReferences: true,
      }));
      scenario.capabilities.workspaces = workspaces;
      const daemon = await installMockDaemon(page, scenario, { baseURL });
      await page.route('**/sessions/search/stream', async (route) => {
        const request = route.request();
        const { q } = request.postDataJSON() as { q: string };
        expect(request.method()).toBe('POST');
        expect(request.postDataJSON()).toMatchObject({
          workspaces: ['store', 'payments'],
          maxResults: 20,
          referencesOnly: true,
        });
        const hits = q ? [foreign, local] : [local];
        const body = [
          frame('start', {
            totalWorkspaces: 2,
            workspaces: workspaces.map(({ cwd }) => ({ workspaceCwd: cwd })),
          }),
          ...hits
            .filter(
              (s) =>
                s.displayName.toLowerCase().includes(q) ||
                s.sessionId.includes(q),
            )
            .map((session) =>
              frame('metadata_hits', {
                workspaceCwd: session.workspaceCwd,
                session,
              }),
            ),
          ...workspaces.map(({ cwd }) =>
            frame('workspace_done', { workspaceCwd: cwd }),
          ),
          frame('done'),
        ].join('');
        await route.fulfill({ contentType: 'text/event-stream', body });
      });
      const { sessionId } = scenario;
      await page.goto(`/session/${sessionId}?language=en-US&theme=light`);
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({ sessionId, replayedCount: 0 }),
      );
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content',
      );
      if (addMenu) {
        await page.getByTestId('composer-add-menu-trigger')[entry]();
        await page.getByTestId('composer-add-menu-sessions')[entry]();
      } else {
        await editor.click();
        await page.keyboard.insertText('@session:');
      }
      const search = addMenu
        ? page.getByTestId('composer-add-menu-sessions-search')
        : page.locator('input[aria-controls="at-mention-listbox"]');
      const items = addMenu
        ? page.getByTestId('composer-add-menu-sessions-item')
        : page.locator('#at-mention-listbox').getByRole('option');
      await expect(items).toHaveCount(1);
      await search.pressSequentially('checkout', { delay: 30 });
      await expect(search).toHaveValue('checkout');
      await expect(items).toHaveCount(2);
      await expect(items).toContainText(['Storefront', 'Payments']);
      await expect(items).toContainText([
        local.displayName,
        foreign.displayName,
      ]);
      await page.screenshot({
        animations: 'disabled',
        path: info.outputPath('search.png'),
      });
      await search.fill(foreign.sessionId.slice(0, 8));
      await expect(items).toHaveCount(1);
      await expect(items).toContainText('Payments');
      await items.click();
      if (!touch) await expect(editor).toBeFocused();
      await page.locator('[data-web-shell-composer-submit]').click();
      await expect
        .poll(() => daemon.promptRequests()[0]?.body)
        .toMatchObject({
          prompt: [
            {
              type: 'text',
              text: expect.stringContaining(`@session:${foreign.sessionId}`),
            },
          ],
        });
    });
  });
}
