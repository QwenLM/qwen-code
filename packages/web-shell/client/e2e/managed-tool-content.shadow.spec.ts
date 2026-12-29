import { devices, expect, test, type Page } from './utils/test';
import {
  REVISION,
  managedApiResponse,
  openOutputPanel,
} from './utils/managed-tool-content-fixtures';

const DATA_RESULT = `data-result/v1 ${JSON.stringify({
  columns: [
    { name: 'Code', type: 'text' },
    { name: 'Note', type: 'text' },
  ],
  rows: [
    ['01', 'Char\tles\n"quoted"'],
    ['=1+1', '02'],
  ],
  truncated: false,
  totalRows: 2,
  source: 'Managed fixture',
  resultId: 'result-1',
  revision: '1',
})}`;
const DATA_BYTES = new TextEncoder().encode(DATA_RESULT);

type Result = {
  preview: {
    text: string;
    truncated: boolean;
    stream_id: string;
    source_start: number;
    source_end: number;
  };
  artifacts: Array<{ byte_length: number }>;
};
type FixtureResponse = {
  events?: Array<{ data?: { result?: Result } }>;
  result?: Result;
  artifact?: { byte_length: number };
  data?: Array<{ artifact?: { byte_length: number } }>;
};

function withDataResult(result: Result): Result {
  return {
    ...result,
    preview: {
      ...result.preview,
      text: DATA_RESULT,
      truncated: false,
      source_start: 0,
      source_end: DATA_BYTES.byteLength,
    },
    artifacts: result.artifacts.map((artifact) => ({
      ...artifact,
      byte_length: DATA_BYTES.byteLength,
    })),
  };
}

function prepareResponse(
  path: string,
  canReadContent: boolean,
): FixtureResponse | undefined {
  const original = managedApiResponse(path, canReadContent);
  if (original === undefined) return undefined;
  const body = structuredClone(original) as FixtureResponse;
  if (body.events) {
    return {
      ...body,
      events: body.events.map((event) =>
        event.data?.result
          ? {
              ...event,
              data: {
                ...event.data,
                result: withDataResult(event.data.result),
              },
            }
          : event,
      ),
    };
  }
  if (body.result) return { ...body, result: withDataResult(body.result) };
  if (body.artifact)
    return {
      ...body,
      artifact: { ...body.artifact, byte_length: DATA_BYTES.byteLength },
    };
  if (body.data)
    return {
      ...body,
      data: body.data.map((item) =>
        item.artifact
          ? {
              ...item,
              artifact: {
                ...item.artifact,
                byte_length: DATA_BYTES.byteLength,
              },
            }
          : item,
      ),
    };
  return body;
}

function withTextAttachmentCapability(
  body: FixtureResponse,
  path: string,
): FixtureResponse {
  if (path.endsWith('/sessions/get')) {
    const sessionBody = body as unknown as {
      capabilities?: Record<string, unknown>;
    };
    sessionBody.capabilities = {
      ...sessionBody.capabilities,
      inputAttachments: true,
    };
  } else if (path.endsWith('/sessions/query')) {
    const query = body as unknown as {
      data?: Array<{ capabilities?: Record<string, unknown> }>;
    };
    query.data = query.data?.map((session) => ({
      ...session,
      capabilities: { ...session.capabilities, inputAttachments: true },
    }));
  }
  return body;
}

async function setupScenario(
  page: Page,
  options?: { textAttachments?: boolean },
) {
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.endsWith('/tasks/get'))
      return route.fulfill({ status: 404, json: { error: 'task not found' } });
    const response = prepareResponse(path, true);
    const body =
      response && options?.textAttachments
        ? withTextAttachmentCapability(response, path)
        : response;
    if (body !== undefined) return route.fulfill({ json: body });
    return route.fulfill({
      status: 500,
      json: { error: `Unexpected request: ${path}` },
    });
  });
  await page.route(
    '**/v1/agents/sessions/**/artifacts/**/content*',
    async (route) => {
      const range = route.request().headers()['range'];
      const headers = {
        etag: `"${REVISION}"`,
        'content-type': 'application/octet-stream',
      };
      if (range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) return route.fulfill({ status: 416 });
        const start = Number(match[1]);
        const end = Math.min(Number(match[2]), DATA_BYTES.byteLength - 1);
        return route.fulfill({
          status: 206,
          headers: {
            ...headers,
            'content-range': `bytes ${start}-${end}/${DATA_BYTES.byteLength}`,
          },
          body: Buffer.from(DATA_BYTES.slice(start, end + 1)),
        });
      }
      return route.fulfill({
        status: 200,
        headers: {
          ...headers,
          'content-length': String(DATA_BYTES.byteLength),
        },
        body: Buffer.from(DATA_BYTES),
      });
    },
  );
}

test('shadow-hosted result cards copy selected cells as one TSV grid @smoke', async ({
  page,
  context,
  baseURL,
}, testInfo) => {
  const chromium = testInfo.project.name.includes('chromium');
  await setupScenario(page);
  if (chromium) {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: baseURL!,
    });
  }
  const panel = await openOutputPanel(page, undefined, { shadow: true });
  const stream = panel.locator('section[aria-label="stdout"]');
  const table = stream.getByRole('table');
  await expect(table).toBeVisible();
  expect(
    await table.evaluate(
      (element) => element.getRootNode() instanceof ShadowRoot,
    ),
  ).toBe(true);
  const rows = table.locator('tbody tr');
  await expect(rows).toHaveCount(2);
  const first = rows.nth(0).locator('td').nth(0).locator('bdi');
  const last = rows.nth(1).locator('td').nth(1).locator('bdi');
  await first.scrollIntoViewIfNeeded();
  const firstBox = await first.boundingBox();
  const lastBox = await last.boundingBox();
  expect(firstBox).not.toBeNull();
  expect(lastBox).not.toBeNull();
  await page.mouse.move(firstBox!.x + 1, firstBox!.y + firstBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    lastBox!.x + lastBox!.width - 1,
    lastBox!.y + lastBox!.height / 2,
    { steps: 10 },
  );
  await page.mouse.up();
  await page.evaluate(() => {
    const store = window as unknown as {
      __copyResult?: { text: string; html: string; prevented: boolean };
    };
    store.__copyResult = undefined;
    document.addEventListener(
      'copy',
      (event) => {
        const data = (event as ClipboardEvent).clipboardData;
        store.__copyResult = {
          text: data?.getData('text/plain') ?? '',
          html: data?.getData('text/html') ?? '',
          prevented: event.defaultPrevented,
        };
      },
      false,
    );
  });
  const expected = '01\t' + '"Char les ""quoted"""\n' + "'=1+1\t02";
  if (chromium) {
    await page.keyboard.press('ControlOrMeta+c');
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(expected);
  } else {
    expect(await page.evaluate(() => document.execCommand('copy'))).toBe(true);
  }
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __copyResult?: {
                text: string;
                html: string;
                prevented: boolean;
              };
            }
          ).__copyResult,
      ),
    )
    .toEqual({ text: expected, html: '', prevented: true });
});

test('stages independent snapshots from the active Managed output without sending', async ({
  page,
}) => {
  await setupScenario(page);
  const submits: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/turns/submit')) submits.push(request.url());
  });
  const panel = await openOutputPanel(page, undefined, { shadow: true });
  const add = panel.getByRole('button', { name: 'Reference result' });
  const tags = page.locator('[data-web-shell-composer-tag]');
  await add.click();
  await add.click();
  await expect(tags).toHaveCount(2);
  const [first, second] = await tags.allTextContents();
  expect(first).not.toBe(second);
  await tags.first().getByRole('button').click();
  await expect(tags).toHaveText([second]);
  expect(submits).toEqual([]);
});

for (const expanded of [false, true]) {
  test(`undoes paste-as-text in shadow-hosted ${expanded ? 'expanded' : 'regular'} touch composer @smoke`, async ({
    browser,
  }, testInfo) => {
    const chromium = testInfo.project.name.includes('chromium');
    const context = await browser.newContext({
      ...devices[chromium ? 'Pixel 7' : 'iPhone 13'],
      baseURL: String(testInfo.project.use.baseURL),
    });
    try {
      const page = await context.newPage();
      await setupScenario(page, { textAttachments: true });
      await page.goto(
        '/e2e/fixtures/managed-tool-content.html?session=managed-s6-session&theme=light&shadow=1',
      );
      if (expanded) {
        const expand = page.getByRole('button', { name: 'Expand editor' });
        await expect(expand).toBeVisible();
        await expand.click();
      }
      const editor = expanded
        ? page.locator('[data-web-shell-expanded-editor] textarea')
        : page.locator('textarea[data-web-shell-composer-editor]');
      await expect(editor).toBeVisible();
      await editor.click();
      if (process.platform === 'darwin' && !chromium) {
        // macOS Playwright WebKit groups separate typing edits into one undo
        // step; seed the draft without typing so undo isolates the paste.
        // Typing-step isolation is asserted on Chromium and Linux WebKit here,
        // and by the execCommand sequence assertion below.
        await editor.evaluate((element) => {
          const textarea = element as HTMLTextAreaElement;
          const descriptor = Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            'value',
          );
          descriptor?.set?.call(textarea, 'abc');
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
      } else {
        await page.keyboard.type('abc');
      }
      await editor.evaluate((element) => {
        (element as HTMLTextAreaElement).setSelectionRange(1, 1);
      });
      await editor.evaluate((element) => {
        const clipboard = new DataTransfer();
        clipboard.setData('text/plain', 'Name\tQTY\nABC\t123');
        element.dispatchEvent(
          new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: clipboard,
          }),
        );
      });
      const dialog = page.locator('[data-web-shell-table-paste]');
      await expect(dialog).toBeVisible();
      await page.evaluate(() => {
        const calls: string[] = [];
        const original = document.execCommand.bind(document);
        document.execCommand = (
          commandId: string,
          showUI?: boolean,
          value?: string,
        ) => {
          calls.push(commandId);
          return original(commandId, showUI, value);
        };
        (window as unknown as { __execCommands: string[] }).__execCommands =
          calls;
      });
      await dialog.locator('[data-paste-action="text"]').click();
      await expect(dialog).toHaveCount(0);
      await expect(editor).toHaveValue('aName\tQTY\nABC\t123bc');
      expect(
        await page.evaluate(
          () =>
            (window as unknown as { __execCommands?: string[] }).__execCommands,
        ),
      ).toEqual(['selectAll', 'insertText']);
      await page.keyboard.press('ControlOrMeta+z');
      await expect(editor).toHaveValue('abc');
      expect(
        await editor.evaluate((element) => {
          const textarea = element as HTMLTextAreaElement;
          return [textarea.selectionStart, textarea.selectionEnd];
        }),
      ).toEqual([1, 1]);
    } finally {
      await context.close();
    }
  });
}
