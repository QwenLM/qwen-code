import { expect, test } from './utils/test';
import {
  ARTIFACT_ID,
  PAGE_BYTES,
  PAGE_TEXT,
  REVISION,
  SESSION_ID,
  managedApiResponse,
} from './utils/managed-tool-content-fixtures';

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
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    const body = managedApiResponse(path, canReadContent);
    if (body !== undefined) return route.fulfill({ json: body });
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
  test(`Managed output content shares the Daemon detail view at ${width}px @smoke`, async ({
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
    // The save seam registers the file entry before the stream writes, so
    // wait for the bytes themselves, not for the entry to exist.
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __s6Saved: { name: string; bytes: number[] }[];
            }
          ).__s6Saved.reduce((total, file) => total + file.bytes.length, 0),
        ),
      )
      .toBe(PAGE_BYTES.byteLength);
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
      path: test.info().outputPath(`managed-output-${width}-${shotTag}.png`),
    });
  });
}

test('Denied content access hides copy and download and never reads bytes @smoke', async ({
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
