import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createProbeServer } from './server.mjs';

const apiHost = 'smoke.cn-beijing.maas.aliyuncs.com';
const offer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const answer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n';

test('forwards a same-origin SDP offer and returns the pure SDP answer', async (t) => {
  const calls = [];
  const server = createProbeServer({
    apiKey: 'fixture-key',
    apiHost,
    fetchAnswer: async (url, request) => {
      calls.push([url, request]);
      return new Response(answer);
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const body = await (await fetch(origin)).text();
  assert.match(body, /Skydive media probe/);
  assert.doesNotMatch(body, /fixture-key/);

  const endpoint = `${origin}/api/realtime/sdp`;
  function send(origin, input) {
    return fetch(endpoint, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/sdp' },
      body: input,
    });
  }
  assert.equal((await send('https://example.test', offer)).status, 403);
  assert.equal((await send(origin, 'invalid SDP')).status, 400);
  assert.equal(calls.length, 0);
  const response = await send(origin, offer);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), answer);
  assert.equal(calls.length, 1);
  const [provider, request] = calls[0];
  assert.equal(
    provider,
    `https://${apiHost}/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime`,
  );
  assert.equal(request.headers.Authorization, 'Bearer fixture-key');
  assert.equal(request.body, offer);
  assert.equal(request.redirect, 'error');
});

test('requires an API key and accepts only a Bailian workspace API Host', () => {
  assert.throws(() => createProbeServer({ apiHost }), /DASHSCOPE_API_KEY/);
  assert.throws(
    () =>
      createProbeServer({
        apiKey: 'fixture-key',
        apiHost: apiHost + '@example.test',
      }),
    /API Host/,
  );
});
