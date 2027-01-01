import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test('a long write destination is readable on touch before approval', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const workspaceCwd = `/projects/${'a'.repeat(160)}/destination`;
  const path = `${workspaceCwd}/src/note.md`;
  const warning = 'Manual approval required';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    events: [
      {
        id: 1,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'write-note',
          toolCall: {
            title: 'Writing to src/note.md',
            kind: 'edit',
            _meta: { toolName: 'write_file' },
            rawInput: { file_path: path },
            content: [
              { type: 'content', content: { type: 'text', text: warning } },
              { type: 'diff', path, oldText: 'before', newText: 'after' },
            ],
          },
          options: [
            { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
            { optionId: 'cancel', label: 'Reject', kind: 'reject_once' },
          ],
        },
      },
    ],
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  const panel = page.locator('[data-web-shell-permission-panel]');
  const destination = panel.getByTitle(path, { exact: true });
  await expect(destination).toHaveText(path);
  expect(
    await destination.evaluate(
      (el) =>
        el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth,
    ),
  ).toBe(true);

  await page.setViewportSize({ width: 375, height: 390 });
  await panel.getByText(warning).scrollIntoViewIfNeeded();
  await expect(panel.getByText(warning)).toBeInViewport();
  await panel.getByRole('radio', { name: 'Reject' }).tap({ trial: true });
  await panel
    .getByRole('radio', { name: 'Yes, allow once' })
    .tap({ trial: true });
});
