import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createProbeServer } from './server.mjs';
import { cardMarker, lineInstructions } from './line-probe.mjs';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const answerer = await browser.newPage();
let offer;
let codecAvailable;
let offerSequence = 0;
const server = createProbeServer({
  apiKey: 'loopback-only',
  apiHost: 'loopback.cn-beijing.maas.aliyuncs.com',
  fetchAnswer: async (_url, request) => {
    offer = request.body;
    const reply = await answerer.evaluate(
      async ({ sdp, sequence }) => {
        window.fixture?.peer?.close();
        document.querySelector('video')?.remove();
        const peer = new RTCPeerConnection();
        const channel = peer.createDataChannel('txt');
        window.fixture = { peer, channel, sequence, events: [] };
        const video = document.createElement('video');
        video.autoplay = true;
        video.muted = true;
        document.body.append(video);
        peer.ontrack = ({ track }) => {
          if (track.kind === 'video')
            video.srcObject = new MediaStream([track]);
        };
        channel.onmessage = ({ data }) => {
          window.fixture.events.push(JSON.parse(data));
        };
        await peer.setRemoteDescription({ type: 'offer', sdp });
        const caps = RTCRtpReceiver.getCapabilities('video').codecs.filter(
          (codec) => codec.mimeType === 'video/H264',
        );
        if (caps.length)
          peer
            .getTransceivers()
            .find((tr) => tr.receiver.track.kind === 'video')
            .setCodecPreferences(caps);
        await peer.setLocalDescription(await peer.createAnswer());
        await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('ICE timeout')),
            4500,
          );
          const check = () => {
            if (peer.iceGatheringState !== 'complete') return;
            clearTimeout(timer);
            peer.removeEventListener('icegatheringstatechange', check);
            resolve();
          };
          peer.addEventListener('icegatheringstatechange', check);
          check();
        });
        return { sdp: peer.localDescription.sdp, h264: caps.length };
      },
      { sdp: request.body, sequence: ++offerSequence },
    );
    codecAvailable = reply.h264;
    return new Response(reply.sdp, {
      headers: { 'content-type': 'application/sdp' },
    });
  },
});
server.listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const page = await browser.newPage();
  const url = `http://127.0.0.1:${server.address().port}/`;
  const send = (event) =>
    answerer.evaluate(
      (message) => window.fixture.channel.send(JSON.stringify(message)),
      event,
    );
  const stats = () =>
    answerer.evaluate(async () => {
      const stats = await window.fixture.peer.getStats();
      return [...stats.values()]
        .filter((r) => r.type === 'inbound-rtp')
        .map((r) => ({
          kind: r.kind,
          frames: r.framesDecoded ?? 0,
          packets: r.packetsReceived ?? 0,
          codec: stats.get(r.codecId)?.mimeType,
        }));
    });
  const begin = async ({ lines = false, flip = false } = {}) => {
    const nextOffer = offerSequence + 1;
    await page.goto(url);
    if (lines) await page.locator('#lines').check();
    if (flip) await page.locator('#flip-after-header').check();
    await page.locator('#connect').click();
    await answerer.waitForFunction(
      (sequence) =>
        window.fixture?.sequence === sequence &&
        window.fixture.channel.readyState === 'open',
      nextOffer,
      { timeout: 6000 },
    );
    assert.match(offer, /m=audio [^\r]*\r?\n(?:(?!m=).)*a=inactive/s);
    await send({ type: 'session.created', session: { id: 'loopback' } });
    await answerer.waitForFunction(
      () => window.fixture.events.length === 1,
      null,
      {
        timeout: 6000,
      },
    );
    const [update] = await answerer.evaluate(() => window.fixture.events);
    assert.equal(update.type, 'session.update');
    assert.equal(
      update.session.instructions,
      lines ? lineInstructions : undefined,
    );
  };
  await begin();
  await send({
    type: 'session.updated',
    session: {
      id: 'wrong-session',
      modalities: ['text'],
      turn_detection: { type: 'server_vad' },
      enable_search: false,
    },
  });
  await page.waitForFunction(() =>
    document.querySelector('#events').textContent.includes('did not confirm'),
  );
  assert.equal(
    (await stats()).some((r) => r.packets > 0),
    false,
  );
  console.log(
    'Browser probe rejects a mismatched session before sending media RTP.',
  );
  await begin();
  assert.equal(
    (await stats()).some((r) => r.packets > 0),
    false,
  );
  await send({
    type: 'session.updated',
    session: {
      id: 'loopback',
      modalities: ['text'],
      turn_detection: { type: 'server_vad' },
      enable_search: false,
    },
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes('Synthetic video track attached'),
  );
  let decoded;
  for (let count = 0; count < 28; count++) {
    await page.locator('#change').click();
    await delay(250);
    decoded = (await stats()).find((r) => r.kind === 'video' && r.frames > 0);
    if (decoded) break;
  }
  assert.ok(decoded, 'Answerer did not decode any synthetic video frames');
  assert.ok(codecAvailable, 'Chromium did not expose H.264');
  assert.equal(decoded.codec?.toLowerCase(), 'video/h264');
  assert.equal(
    (await stats()).some((r) => r.kind === 'audio' && r.packets > 0),
    false,
  );
  await page.locator('#stop').click();
  await page.waitForFunction(
    () => document.querySelector('#connect').disabled === false,
  );
  console.log(
    'Browser probe decoded real H.264 after matched confirmation, with inactive audio.',
  );
  await begin({ lines: true });
  await send({
    type: 'session.updated',
    session: {
      id: 'loopback',
      modalities: ['text'],
      turn_detection: { type: 'server_vad' },
      instructions: 'Different instructions',
    },
  });
  await page.waitForFunction(() =>
    document.querySelector('#events').textContent.includes('did not confirm'),
  );
  assert.ok((await stats()).every(({ packets }) => packets === 0));

  await begin({ lines: true });
  await send({
    type: 'session.updated',
    session: {
      id: 'loopback',
      modalities: ['text'],
      turn_detection: { type: 'server_vad' },
      instructions: lineInstructions,
    },
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes('Synthetic video track attached'),
  );
  const log = page.locator('#events');
  const card = (await log.textContent()).match(
    /Synthetic card drawn: ([0-9]{6})/,
  )[1];
  await page.locator('#change').click();
  const text = 'skydive-lines/1\nLABEL 1000 1000 "' + card + '"\n';
  const ids = {
    response_id: 'r1',
    item_id: 'i1',
    output_index: 0,
    content_index: 0,
  };
  await send({ type: 'response.created', response: { id: 'r1' } });
  await send({
    type: 'response.text.delta',
    ...ids,
    event_id: 'd1',
    delta: text.slice(0, -1),
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes('response.text.delta'),
  );
  assert.doesNotMatch(await log.textContent(), /First complete LABEL/);
  await send({
    type: 'response.text.delta',
    ...ids,
    event_id: 'd2',
    delta: '\n',
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes(
        'First complete LABEL before terminal: previous card.',
      ),
  );
  await send({ type: 'response.text.done', ...ids, text });
  await send({
    type: 'response.done',
    response: {
      id: 'r1',
      status: 'completed',
      output: [
        {
          id: 'i1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text }],
        },
      ],
    },
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes('Completed response matched the line output.'),
  );
  assert.deepEqual(
    await answerer.evaluate(() =>
      window.fixture.events.map(({ type }) => type),
    ),
    ['session.update'],
  );
  console.log(
    'Browser line probe distinguished a prior card and reported the complete line before terminal without sending tests back to the peer.',
  );

  await page.locator('#stop').click();
  await begin({ lines: true, flip: true });
  await send({
    type: 'session.updated',
    session: {
      id: 'loopback',
      modalities: ['text'],
      turn_detection: { type: 'server_vad' },
      instructions: lineInstructions,
    },
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes('Synthetic video track attached'),
  );
  const decodeCard = async ({ expected, previous }) => {
    const decoded = await answerer.waitForFunction(
      ({ marker, expected, previous }) => {
        const video = document.querySelector('video');
        if (video.readyState < 2 || !video.videoWidth) return false;
        const canvas = (window.fixture.cardReader ??=
          document.createElement('canvas'));
        canvas.width = 480;
        canvas.height = 160;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const { bits, x, y, cell, height } = marker;
        const strip = context.getImageData(
          x,
          y + height / 2,
          bits * cell,
          1,
        ).data;
        let number = 0;
        for (let index = 0; index < bits; index++) {
          if (strip[(index * cell + cell / 2) * 4] > 128) number |= 1 << index;
        }
        if (number < 100000 || number > 999999 || number === previous)
          return false;
        return expected === undefined || number === expected ? number : false;
      },
      { marker: cardMarker, expected, previous },
      { timeout: 6000 },
    );
    return decoded.jsonValue();
  };
  const initial = Number(
    (await log.textContent()).match(/Synthetic card drawn: ([0-9]{6})/)[1],
  );
  assert.equal(await decodeCard({ expected: initial }), initial);
  assert.ok(await page.locator('#change').isDisabled());
  await send({ type: 'response.created', response: { id: 'r1' } });
  const header = 'skydive-lines/1\n';
  await send({
    ...ids,
    type: 'response.text.delta',
    event_id: 'header',
    delta: header,
  });
  const next = await decodeCard({ previous: initial });
  const label = `LABEL 1000 1000 "${next}"\n`;
  const challengedText = header + label;
  await send({
    ...ids,
    type: 'response.text.delta',
    event_id: 'label',
    delta: label,
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes(
        'First complete LABEL before terminal: current card.',
      ),
  );
  await send({ ...ids, type: 'response.text.done', text: challengedText });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes('response.text.done'),
  );
  assert.doesNotMatch(await log.textContent(), /Confirmed card challenge/);
  await send({
    type: 'response.done',
    response: {
      id: 'r1',
      status: 'completed',
      output: [
        {
          id: 'i1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: challengedText }],
        },
      ],
    },
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes('Confirmed card challenge: new card'),
  );
  const changes = (await log.textContent()).match(
    /Synthetic card drawn:/g,
  ).length;
  const coalesced = { ...ids, response_id: 'r2', item_id: 'i2' };
  await send({ type: 'response.created', response: { id: 'r2' } });
  await send({
    type: 'response.text.delta',
    ...coalesced,
    event_id: 'together',
    delta: challengedText,
  });
  await send({
    type: 'response.text.done',
    ...coalesced,
    text: challengedText,
  });
  await send({
    type: 'response.done',
    response: {
      id: 'r2',
      status: 'completed',
      output: [
        {
          id: 'i2',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: challengedText }],
        },
      ],
    },
  });
  await page.waitForFunction(() =>
    document
      .querySelector('#events')
      .textContent.includes(
        'No card challenge: the header did not arrive separately.',
      ),
  );
  assert.equal(
    (await log.textContent()).match(/Synthetic card drawn:/g).length,
    changes,
  );
  assert.deepEqual(
    await answerer.evaluate(() =>
      window.fixture.events.map(({ type }) => type),
    ),
    ['session.update'],
  );
  await page.locator('#stop').click();
  assert.ok(await page.locator('#change').isEnabled());
  console.log(
    'Browser probe verified a new decoded card after the response header and recorded it only on a matching terminal.',
  );
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
