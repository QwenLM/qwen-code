import { expect, test, type Page } from './utils/test';
import {
  REVISION,
  managedApiResponse,
  openOutputPanel,
} from './utils/managed-tool-content-fixtures';

const DATA_RESULT = `data-result/v1 ${JSON.stringify({
  columns: [
    { name: 'Region', type: 'text' },
    { name: 'Units', type: 'integer' },
  ],
  rows: [
    ['North', 12],
    ['=1+1', 138],
    ['South', 45],
  ],
  truncated: false,
  totalRows: 3,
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

async function setupScenario(page: Page) {
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    if (path.endsWith('/tasks/get'))
      return route.fulfill({ status: 404, json: { error: 'task not found' } });
    const body = prepareResponse(path, true);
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

test('shadow-hosted result cards protect native selected copy @smoke', async ({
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
  const cell = table.getByText('=1+1', { exact: true });
  await expect(cell).toBeVisible();
  await cell.scrollIntoViewIfNeeded();
  const box = await cell.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 1, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width - 1, box!.y + box!.height / 2, {
    steps: 10,
  });
  await page.mouse.up();
  expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(
    '=1+1',
  );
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
  if (chromium) {
    await page.keyboard.press('ControlOrMeta+c');
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("'=1+1");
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
    .toEqual({ text: "'=1+1", html: '', prevented: true });
});
