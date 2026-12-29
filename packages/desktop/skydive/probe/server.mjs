import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const model = 'qwen3.8-omni-flash-realtime';
const sdpLimit = 128 * 1024;
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/probe.mjs': ['probe.mjs', 'text/javascript; charset=utf-8'],
  '/ink-probe.mjs': ['ink-probe.mjs', 'text/javascript; charset=utf-8'],
  '/line-probe.mjs': ['line-probe.mjs', 'text/javascript; charset=utf-8'],
};

function send(response, status, body, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': type,
    'Content-Security-Policy':
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': 'camera=(), display-capture=()',
  });
  response.end(body);
}

async function readSdp(stream) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > sdpLimit) throw new Error('SDP exceeded size limit');
    chunks.push(chunk);
  }
  const sdp = Buffer.concat(chunks).toString('utf8');
  if (!/^v=0\r?\n/.test(sdp)) throw new Error('Invalid SDP');
  return sdp;
}

export function createProbeServer({ apiKey, apiHost, fetchAnswer = fetch }) {
  if (!apiKey?.trim()) throw new Error('Set DASHSCOPE_API_KEY on the server.');
  if (
    !/^[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/i.test(
      apiHost ?? '',
    )
  ) {
    throw new Error(
      'Set SKYDIVE_API_HOST to the workspace API Host without a scheme or path.',
    );
  }
  const provider = `https://${apiHost}/api/v1/webrtc/realtime?model=${model}`;
  const server = createServer(
    { requestTimeout: 20_000 },
    async (request, response) => {
      const host = `127.0.0.1:${server.address().port}`;
      if (request.headers.host !== host) {
        send(response, 403, 'Use the loopback URL printed by the probe.');
        return;
      }
      try {
        if (request.method === 'GET' && Object.hasOwn(assets, request.url)) {
          const [file, type] = assets[request.url];
          send(
            response,
            200,
            await readFile(new URL(file, import.meta.url)),
            type,
          );
          return;
        }
        if (request.method !== 'POST' || request.url !== '/api/realtime/sdp') {
          send(response, 404, 'Unknown probe route.');
          return;
        }
        if (
          request.headers.origin !== `http://${host}` ||
          request.headers['content-type'] !== 'application/sdp'
        ) {
          send(response, 403, 'Use the same-origin SDP probe.');
          return;
        }
        let offer;
        try {
          offer = await readSdp(request);
        } catch {
          send(response, 400, 'Expected a valid SDP offer.');
          return;
        }
        const upstream = await fetchAnswer(provider, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey.trim()}`,
            'Content-Type': 'application/sdp',
          },
          body: offer,
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        });
        if (upstream.status !== 200) {
          await upstream.body?.cancel();
          send(
            response,
            502,
            `Provider rejected SDP with HTTP ${upstream.status}.`,
          );
          return;
        }
        send(response, 200, await readSdp(upstream.body), 'application/sdp');
      } catch {
        send(response, 502, 'SDP exchange failed.');
      }
    },
  );
  return server;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const server = createProbeServer({
      apiKey: process.env.DASHSCOPE_API_KEY,
      apiHost: process.env.SKYDIVE_API_HOST,
    });
    server.listen(0, '127.0.0.1', () => {
      console.log(
        `Skydive synthetic media probe: http://127.0.0.1:${server.address().port}/`,
      );
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
