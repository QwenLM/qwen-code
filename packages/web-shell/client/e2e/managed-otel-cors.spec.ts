import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from './utils/test';

test.use({
  launchOptions: {
    args: [
      '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests',
    ],
  },
});

const TELEMETRY = {
  schemaVersion: 1,
  sessionId: 'sess-1',
  recordCount: 1,
  truncated: false,
  timingSamplesTruncated: false,
  attempts: [
    {
      v: 1,
      executionId: 'exec-1',
      sessionId: 'sess-1',
      source: 'main',
      model: 'qwen3-coder-plus',
      startedAt: 1_700_000_000_000,
      at: 1_700_000_000_300,
      durationMs: 300,
      outcome: 'success',
    },
  ],
  timingSamplesByModel: {},
  failuresByModel: {},
  usageHistory: { truncated: false, minutes: [], turns: [] },
};

/** Mirrors the local gateway's bearer-only CORS: no Allow-Credentials header. */
function startBearerOnlyCorsGateway(): Promise<{
  server: Server;
  url: string;
  preflights: string[];
  requests: string[];
}> {
  const preflights: string[] = [];
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': req.headers.origin ?? '',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization,accept',
      'Access-Control-Allow-Private-Network': 'true',
    };
    if (req.method === 'OPTIONS') {
      preflights.push(req.url ?? '');
      res.writeHead(204, cors);
      res.end();
      return;
    }
    requests.push(req.url ?? '');
    res.writeHead(200, {
      ...cors,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(TELEMETRY));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        preflights,
        requests,
      });
    });
  });
}

async function stopGateway(peer: { server: Server }) {
  await new Promise<void>((resolve) => {
    peer.server.close(() => resolve());
    peer.server.closeAllConnections();
  });
}

test('getModelTelemetry keeps cross-origin bearer access without credentials opt-in @smoke', async ({
  page,
}) => {
  const peer = await startBearerOnlyCorsGateway();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    // No page.route() here: request interception bypasses CORS preflight.
    // The fixture's CSP connect-src admits the peer through the ?daemon= query.
    await page.goto(
      `/e2e/fixtures/managed-otel-cors.html?api=${encodeURIComponent(peer.url)}&daemon=${encodeURIComponent(peer.url)}`,
    );
    await page.getByRole('button', { name: 'Fetch telemetry' }).click();
    await expect(page.getByTestId('result')).toHaveText('records:1');
    expect(peer.preflights.length).toBeGreaterThanOrEqual(1);
    expect(peer.requests).toEqual(['/managed/local/telemetry/sessions/sess-1']);
    expect(errors).toEqual([]);
  } finally {
    await stopGateway(peer);
  }
});
