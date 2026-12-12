import { expect, test } from './utils/test';

const SESSION_ID = 'managed-s6-session';
const TURN_ID = 'turn-1';
const ITEM_ID = 'item-1';
const ARTIFACT_ID = 'artifact-1';
const REVISION = 'a'.repeat(64);
const PREVIEW_TEXT = JSON.stringify(
  { status: 'ok', items: [1, 2, 3] },
  null,
  2,
);
const PAGE_TEXT = 'hello from the captured stdout\n';
const PAGE_BYTES = new TextEncoder().encode(PAGE_TEXT);

const artifact = {
  object: 'agent.artifact',
  id: ARTIFACT_ID,
  session_id: SESSION_ID,
  result_id: 'result-1',
  revision: REVISION,
  stream_role: 'stdout',
  byte_length: PAGE_BYTES.byteLength,
  sha256: REVISION,
  media_type: 'text/plain',
  availability: 'available',
  created_at: 1,
};

const toolResult = {
  id: 'result-1',
  session_id: SESSION_ID,
  turn_id: TURN_ID,
  item_id: ITEM_ID,
  projection_revision: 1,
  execution_status: 'success',
  capture_status: 'complete',
  delivery_status: 'committed',
  capture_scope: 'process_pipes',
  upstream_truncated: false,
  preview: {
    text: PREVIEW_TEXT,
    truncated: false,
    stream_id: 'stdout',
    source_start: 0,
    source_end: PREVIEW_TEXT.length,
  },
  artifacts: [artifact],
};

const session = {
  sessionId: SESSION_ID,
  agentId: 'agent-a',
  status: 'active',
  title: 'S6 output fixture',
  createdAt: 1,
  updatedAt: 3,
  lastSequence: 3,
  activeTurn: {
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    status: 'completed',
    submittedAt: 1,
  },
  environment: { state: 'ready' },
  workspace: {
    workspaceId: 'ws-a',
    cwdRelative: '.',
    contextRevision: 1,
    state: 'ready',
  },
  capabilities: { artifacts: true, workspaceTurns: true },
};

// Java wire events: the provider's projector maps these to the internal
// transcript types and requires coveredSequence on the transcript page.
const events = [
  {
    sequence: 1,
    createdAt: 1000,
    type: 'turn.accepted',
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    data: { input: [{ type: 'input_text', text: 'Run the report' }] },
  },
  {
    sequence: 2,
    createdAt: 2000,
    type: 'item.tool_call.updated',
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    itemId: ITEM_ID,
    data: {
      status: 'completed',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      result: toolResult,
    },
  },
  {
    sequence: 3,
    createdAt: 3000,
    type: 'turn.completed',
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    data: {},
  },
];

async function setupScenario(
  page: import('@playwright/test').Page,
  canReadContent: boolean,
) {
  const contentRequests: string[] = [];
  await page.addInitScript(() => {
    // The host save seam: headless Chromium has no native save picker, so
    // collect what the production download path writes through it.
    (window as unknown as Record<string, unknown>)['__s6Saved'] = [];
    (window as unknown as Record<string, unknown>)['showSaveFilePicker'] =
      async (options: { suggestedName: string }) => {
        const chunks: number[] = [];
        (
          window as unknown as {
            __s6Saved: { name: string; bytes: number[] }[];
          }
        ).__s6Saved.push({ name: options.suggestedName, bytes: chunks });
        return {
          createWritable: async () =>
            new WritableStream<Uint8Array>({
              write(chunk) {
                chunks.push(...chunk);
              },
            }),
        };
      };
  });
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (path.endsWith('/workspace-extensions/query'))
      return route.fulfill({ json: { supported: false, extensions: [] } });
    if (path.endsWith('/workspaces/worktrees/options'))
      return route.fulfill({
        json: {
          supported: true,
          baseCommit: 'a'.repeat(40),
          branches: ['main'],
          currentBranch: 'main',
        },
      });
    if (path.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (path.endsWith('/sessions/query'))
      return route.fulfill({ json: { data: [session], hasMore: false } });
    if (path.endsWith('/sessions/get')) return route.fulfill({ json: session });
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project A',
              canCreateSession: true,
              state: 'active',
              defaultCwdRelative: '.',
            },
          ],
          hasMore: false,
          capabilities: { workspaceBinding: true },
        },
      });
    if (path.endsWith('/workspaces/get'))
      return route.fulfill({
        json: {
          workspaceId: 'ws-a',
          displayName: 'Project A',
          canCreateSession: true,
          state: 'active',
          defaultCwdRelative: '.',
        },
      });
    if (path.endsWith('/transcript/query'))
      return route.fulfill({
        json: {
          items: [],
          events,
          coveredSequence: 3,
          olderCursor: null,
          hasMore: false,
        },
      });
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.endsWith('/session-skills/query'))
      return route.fulfill({ json: { skills: [] } });
    if (path.endsWith('/tool-results/get'))
      return route.fulfill({
        json: { result: toolResult, access: { can_read_content: true } },
      });
    if (path.endsWith('/artifacts/get'))
      return route.fulfill({
        json: { artifact, access: { can_read_content: canReadContent } },
      });
    if (path.endsWith('/artifacts/query'))
      return route.fulfill({
        json: {
          data: [{ artifact, access: { can_read_content: canReadContent } }],
          hasMore: false,
          nextCursor: null,
        },
      });
    return route.fulfill({
      status: 500,
      json: { error: `Unexpected request: ${path}` },
    });
  });
  await page.route(
    '**/v1/agents/sessions/**/artifacts/**/content*',
    async (route) => {
      const request = route.request();
      contentRequests.push(request.headers()['range'] ?? 'full');
      const range = request.headers()['range'];
      const headers = {
        etag: `"${REVISION}"`,
        'content-type': 'application/octet-stream',
      };
      if (range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) return route.fulfill({ status: 416 });
        const start = Number(match[1]);
        const end = Math.min(Number(match[2]), PAGE_BYTES.byteLength - 1);
        return route.fulfill({
          status: 206,
          headers: {
            ...headers,
            'content-range': `bytes ${start}-${end}/${PAGE_BYTES.byteLength}`,
          },
          body: Buffer.from(PAGE_BYTES.slice(start, end + 1)),
        });
      }
      return route.fulfill({
        status: 200,
        headers: {
          ...headers,
          'content-length': String(PAGE_BYTES.byteLength),
        },
        body: Buffer.from(PAGE_BYTES),
      });
    },
  );
  return { contentRequests };
}

async function openOutputPanel(page: import('@playwright/test').Page) {
  await page.goto(
    `/e2e/fixtures/managed-tool-content.html?session=${SESSION_ID}&theme=light`,
  );
  const toolHeader = page.getByRole('button', { name: 'Shell', exact: true });
  await expect(toolHeader).toBeVisible();
  await toolHeader.click();
  const viewOutput = page.getByRole('button', { name: 'View output' });
  await expect(viewOutput).toBeVisible();
  await viewOutput.click();
  const dialog = page.getByRole('dialog', { name: 'Outputs' });
  await expect(dialog).toBeVisible();
  return dialog;
}

for (const width of [1280, 390]) {
  test(`Managed output content shares the Daemon detail view at ${width}px`, async ({
    page,
    context,
    baseURL,
  }) => {
    const shotTag = process.env['S6_SHOT_TAG'] ?? 'after';
    await setupScenario(page, true);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: baseURL!,
    });
    await page.setViewportSize({ width, height: 844 });
    const dialog = await openOutputPanel(page);
    // Exactly one dialog: the panel must not nest a second layer.
    await expect(page.getByRole('dialog')).toHaveCount(1);

    const preview = dialog.locator('section[aria-label="Approved preview"]');
    await expect(preview).toContainText('"status": "ok"');
    // Daemon parity: the JSON excerpt renders as a fenced code block with
    // the shared Markdown copy button, not a bare pre.
    await expect(
      preview.locator('[data-selection-code-language="json"]'),
    ).toBeVisible();
    await expect(
      preview.getByRole('button', { name: 'Copy', exact: true }),
    ).toBeVisible();

    const stream = dialog.locator('section[aria-label="stdout"]');
    await expect(stream.locator('[data-managed-output-bytes]')).toHaveText(
      PAGE_TEXT,
    );
    await expect(stream).toContainText(
      `Bytes 0–${PAGE_BYTES.byteLength} of ${PAGE_BYTES.byteLength}`,
    );
    const copyPage = stream.getByRole('button', { name: 'Copy', exact: true });
    await expect(copyPage).toBeVisible();
    await copyPage.click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(PAGE_TEXT);
    await expect(stream).toContainText('Copied');

    const download = stream.getByRole('button', { name: 'Download' });
    await expect(download).toBeVisible();
    await download.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __s6Saved: { name: string; bytes: number[] }[];
              }
            ).__s6Saved,
        ),
      )
      .toHaveLength(1);
    const saved = await page.evaluate(
      () =>
        (
          window as unknown as {
            __s6Saved: { name: string; bytes: number[] }[];
          }
        ).__s6Saved[0],
    );
    expect(saved.name).toBe(`stdout-${ARTIFACT_ID}.log`);
    expect(new Uint8Array(saved.bytes)).toEqual(PAGE_BYTES);

    await page.screenshot({
      path: `../../.qwen/e2e-tests/s6-screenshots/managed-output-${width}-${shotTag}.png`,
    });
  });
}

test('Denied content access hides copy and download and never reads bytes', async ({
  page,
}) => {
  const { contentRequests } = await setupScenario(page, false);
  await page.setViewportSize({ width: 1280, height: 844 });
  const dialog = await openOutputPanel(page);
  const stream = dialog.locator('section[aria-label="stdout"]');
  await expect(stream).toContainText(
    'Original output is not available to your account.',
  );
  await expect(
    stream.getByRole('button', { name: 'Copy', exact: true }),
  ).toHaveCount(0);
  await expect(stream.getByRole('button', { name: 'Download' })).toHaveCount(0);
  expect(contentRequests).toEqual([]);
});
