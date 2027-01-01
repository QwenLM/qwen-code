import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from './utils/test';
import {
  ARTIFACT_ID,
  PAGE_BYTES,
  PAGE_TEXT,
  REVISION,
  installSaveSeam,
  managedApiResponse,
  openOutputPanel,
  readFirstSavedFile,
} from './utils/managed-tool-content-fixtures';

// Headless Chromium has no permission prompt for the local-network access
// check, and the disposable backend lives on another loopback port; disable
// that check for this spec's browser only (CORS still applies in full).
test.use({
  launchOptions: {
    args: [
      '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests',
    ],
  },
});

interface WireLog {
  ranges: string[];
  ifMatch: string[];
  contentStatus: number[];
}

interface BackendOptions {
  canReadContent: boolean;
  failContentRead: boolean;
}

// The Managed client fetches with credentials: 'include', so a wildcard
// origin is rejected by the browser; echo the caller and allow credentials.
function corsHeaders(req: import('node:http').IncomingMessage) {
  return {
    'access-control-allow-origin': req.headers.origin ?? '*',
    'access-control-allow-credentials': 'true',
    'access-control-expose-headers': 'ETag, Content-Range, Content-Length',
  };
}

/** Real socket backend: no route mocks, real Range/ETag/If-Match handling. */
function startBackend(
  options: BackendOptions,
  log: WireLog,
): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const cors = corsHeaders(req);
    const send = (
      status: number,
      headers: Record<string, string>,
      body?: Buffer,
    ) => {
      res.writeHead(status, { ...cors, ...headers });
      res.end(body);
    };
    if (req.method === 'OPTIONS') {
      return send(204, {
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers':
          'content-type, if-match, range, x-qwen-tenant-id',
        'access-control-allow-private-network': 'true',
      });
    }
    if (
      req.method === 'POST' &&
      url.pathname.startsWith('/api/agent/web-shell/v1/')
    ) {
      if (url.pathname.endsWith('/events/stream')) {
        res.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
        return res.end();
      }
      const body = managedApiResponse(url.pathname, options.canReadContent);
      if (body === undefined)
        return send(
          404,
          { 'content-type': 'application/json' },
          Buffer.from('{}'),
        );
      return send(
        200,
        { 'content-type': 'application/json' },
        Buffer.from(JSON.stringify(body)),
      );
    }
    if (
      req.method === 'GET' &&
      /\/v1\/agents\/sessions\/[^/]+\/artifacts\/[^/]+\/content$/.test(
        url.pathname,
      )
    ) {
      const ifMatch = req.headers['if-match'] ?? '';
      log.ifMatch.push(ifMatch);
      if (ifMatch !== `"${REVISION}"`) {
        log.contentStatus.push(412);
        return send(
          412,
          { 'content-type': 'application/json' },
          Buffer.from('{}'),
        );
      }
      if (options.failContentRead) {
        log.contentStatus.push(403);
        return send(
          403,
          { 'content-type': 'application/json' },
          Buffer.from('{"code":"forbidden"}'),
        );
      }
      const range = req.headers['range'];
      const etag = `"${REVISION}"`;
      if (range) {
        log.ranges.push(range);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) {
          log.contentStatus.push(416);
          return send(416, {});
        }
        const start = Number(match[1]);
        const end = Math.min(Number(match[2]), PAGE_BYTES.byteLength - 1);
        log.contentStatus.push(206);
        return send(
          206,
          {
            etag,
            'content-type': 'application/octet-stream',
            'content-range': `bytes ${start}-${end}/${PAGE_BYTES.byteLength}`,
          },
          Buffer.from(PAGE_BYTES.slice(start, end + 1)),
        );
      }
      log.ranges.push('full');
      log.contentStatus.push(200);
      return send(
        200,
        {
          etag,
          'content-type': 'application/octet-stream',
          'content-length': String(PAGE_BYTES.byteLength),
        },
        Buffer.from(PAGE_BYTES),
      );
    }
    return send(404, { 'content-type': 'application/json' }, Buffer.from('{}'));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

/** Wire observation local to this spec: record every clipboard write. */
async function installClipboardSpy(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>)['__s6Writes'] = [];
    const clipboard = navigator.clipboard;
    if (clipboard) {
      const original = clipboard.writeText.bind(clipboard);
      clipboard.writeText = (text: string) => {
        (window as unknown as { __s6Writes: string[] }).__s6Writes.push(text);
        return original(text);
      };
    }
  });
}

/**
 * The dev server ships a connect-src 'self' CSP; the real backend lives on
 * its own origin, so relax the policy for this fixture document only (same
 * pattern as managed-local-files.spec.ts).
 */
async function relaxFixtureCsp(page: import('@playwright/test').Page) {
  await page.route(
    '**/e2e/fixtures/managed-tool-content.html**',
    async (route) => {
      const response = await route.fetch();
      const headers = { ...response.headers() };
      delete headers['content-security-policy'];
      await route.fulfill({ response, headers });
    },
  );
}

for (const width of [1280, 390]) {
  test(`real wire backend serves the unified output content at ${width}px`, async ({
    page,
    context,
    baseURL,
  }) => {
    const log: WireLog = { ranges: [], ifMatch: [], contentStatus: [] };
    const { server, origin } = await startBackend(
      { canReadContent: true, failContentRead: false },
      log,
    );
    try {
      await installSaveSeam(page);
      await installClipboardSpy(page);
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: baseURL!,
      });
      await page.setViewportSize({ width, height: 844 });
      await relaxFixtureCsp(page);
      const panel = await openOutputPanel(page, origin);
      await expect(panel.locator('[role="dialog"]')).toHaveCount(0);

      const preview = panel.locator('section[aria-label="Approved preview"]');
      await expect(
        preview.locator('[data-selection-code-language="json"]'),
      ).toBeVisible();
      const stream = panel.locator('section[aria-label="stdout"]');
      await expect(stream.locator('[data-managed-output-bytes]')).toHaveText(
        PAGE_TEXT,
      );
      await stream
        .getByRole('button', { name: 'Copy stdout', exact: true })
        .click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(PAGE_TEXT);
      await stream.getByRole('button', { name: 'Download' }).click();
      const saved = await readFirstSavedFile(page);
      expect(saved.name).toBe(`stdout-${ARTIFACT_ID}.log`);
      expect(new Uint8Array(saved.bytes)).toEqual(PAGE_BYTES);

      // Wire-level proof: the reader negotiated revision and range over the
      // socket, and the server answered with a partial content response.
      expect(log.ifMatch).toContain(`"${REVISION}"`);
      expect(log.ranges.some((range) => range.startsWith('bytes=0-'))).toBe(
        true,
      );
      expect(log.contentStatus).toContain(206);
      expect(log.contentStatus).toContain(200);

      await page.screenshot({
        path: test.info().outputPath(`real-backend-${width}.png`),
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
}

test('real wire backend: denied access never requests bytes', async ({
  page,
}) => {
  const log: WireLog = { ranges: [], ifMatch: [], contentStatus: [] };
  const { server, origin } = await startBackend(
    { canReadContent: false, failContentRead: false },
    log,
  );
  try {
    await page.setViewportSize({ width: 1280, height: 844 });
    await relaxFixtureCsp(page);
    const panel = await openOutputPanel(page, origin);
    const stream = panel.locator('section[aria-label="stdout"]');
    await expect(stream).toContainText(
      'Original output is not available to your account.',
    );
    await expect(
      stream.getByRole('button', { name: 'Copy stdout', exact: true }),
    ).toHaveCount(0);
    expect(log.ranges).toEqual([]);
    expect(log.contentStatus).toEqual([]);
  } finally {
    server.close();
  }
});

test('real wire backend: a failed byte read leaves Copy inert', async ({
  page,
}) => {
  const log: WireLog = { ranges: [], ifMatch: [], contentStatus: [] };
  const { server, origin } = await startBackend(
    { canReadContent: true, failContentRead: true },
    log,
  );
  try {
    await installSaveSeam(page);
    await installClipboardSpy(page);
    await page.setViewportSize({ width: 1280, height: 844 });
    await relaxFixtureCsp(page);
    const panel = await openOutputPanel(page, origin);
    const stream = panel.locator('section[aria-label="stdout"]');
    const copy = stream.getByRole('button', {
      name: 'Copy stdout',
      exact: true,
    });
    await expect(copy).toBeDisabled();
    await expect(stream).toContainText(
      'Original output is not available to your account.',
    );
    await copy.click({ force: true });
    const writes = await page.evaluate(
      () => (window as unknown as { __s6Writes: string[] }).__s6Writes,
    );
    expect(writes).toEqual([]);
    await expect(stream).not.toContainText('Copied');
    expect(log.contentStatus).toContain(403);
  } finally {
    server.close();
  }
});
