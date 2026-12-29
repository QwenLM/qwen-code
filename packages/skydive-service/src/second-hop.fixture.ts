import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
  VideoBufferType,
  VideoCodec,
  VideoFrame,
  VideoSource,
} from '@livekit/rtc-node';
import type { LocalParticipant } from '@livekit/rtc-node';
import { createGateway } from './gateway.js';
import {
  call,
  MICROPHONE_ACTIVE_TOPIC,
  MICROPHONE_OFF_TOPIC,
  MICROPHONE_ON_TOPIC,
  MICROPHONE_READY_TOPIC,
  MODEL_TEXT_TOPIC,
  MODEL_RESPONSE_TOPIC,
  OBSERVATION_TOPIC,
  readTicket,
  READY_METHOD,
} from './protocol.js';
import { tagFrame } from './room-observation.js';
import { runRoomWorker } from './worker.js';

export async function until(
  check: () => boolean | Promise<boolean>,
  timeout = 9000,
) {
  const deadline = performance.now() + timeout;
  while (!(await check())) {
    assert.ok(
      performance.now() < deadline,
      'Model fixture condition timed out',
    );
    await delay(70);
  }
}

export async function provider(
  python: string,
  mode:
    | 'ok'
    | 'action-feedback'
    | 'mismatch'
    | 'hold'
    | 'low-level'
    | 'voice'
    | 'voice-refused'
    | 'voice-cancel'
    | 'duplex'
    | 'playback'
    | 'playback-cancel'
    | 'playback-refused'
    | 'line-ink'
    | 'cancel-completed'
    | 'cancel-overlap'
    | 'cancel-wrong-id'
    | 'cancel-timeout',
) {
  const fixture = fileURLToPath(
    new URL('../model/fixture.py', import.meta.url),
  );
  const process = spawn(python, ['-I', '-u', fixture, mode], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(process, 'close');
  const lines = createInterface({ input: process.stdout });
  const events: Array<{
    kind: string;
    port?: number;
    width?: number;
    height?: number;
    tone?: string;
  }> = [];
  const observed = (kind: string) =>
    events.some((event) => event.kind === kind);
  lines.on('line', (line) => events.push(JSON.parse(line)));
  const stop = async () => {
    if (process.exitCode === null && process.signalCode === null)
      process.kill('SIGTERM');
    await exited;
    lines.close();
  };
  try {
    await until(() => observed('listen') || process.exitCode !== null);
    const port = events.find((event) => event.kind === 'listen')?.port;
    assert.ok(port, 'Mock model did not bind its loopback port');
    return {
      observed,
      events,
      stop,
      config: {
        python,
        key: 'synthetic-key',
        microphone:
          mode === 'voice' ||
          mode === 'voice-refused' ||
          mode === 'voice-cancel' ||
          mode === 'duplex',
        lineInk: mode === 'line-ink',
        playback: mode.startsWith('playback') || mode === 'duplex',
        destination: `http://127.0.0.1:${port}/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime`,
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

export function pattern(swapped: boolean) {
  const data = new Uint8Array((64 * 48 * 3) / 2).fill(128);
  for (let row = 0; row < 48; row++) {
    data.fill(swapped ? 200 : 35, row * 64, row * 64 + 32);
    data.fill(swapped ? 35 : 200, row * 64 + 32, row * 64 + 64);
  }
  return new VideoFrame(data, 64, 48, VideoBufferType.I420);
}

export function tone(hz: number) {
  const samples = new Int16Array(960);
  for (let i = 0; i < samples.length; i++)
    samples[i] = Math.round(Math.sin((i * hz * 2 * Math.PI) / 48_000) * 14_000);
  return new AudioFrame(samples, 48_000, 1, 960);
}

async function verifyMicrophone(
  local: LocalParticipant,
  mock: Awaited<ReturnType<typeof provider>>,
  announced: () => string | undefined,
  pulse: () => Promise<void>,
) {
  const publish = new TrackPublishOptions();
  publish.source = TrackSource.SOURCE_MICROPHONE;
  publish.red = false;
  publish.dtx = false;
  const hasTone = (tone: string) =>
    mock.events.some(
      (event) => event.kind === 'audio-tone' && event.tone === tone,
    );
  const signal = (topic: string, sid: string) =>
    local.publishData(Buffer.from(sid), {
      reliable: true,
      topic,
      destination_identities: ['worker'],
    });
  async function play(
    source: AudioSource,
    hz: number,
    untilTone?: 'low' | 'high',
  ) {
    const frame = tone(hz);
    for (let index = 0; index < 45; index++) {
      if (index % 6 === 0) await pulse();
      await source.captureFrame(frame);
      await delay(20);
      if (untilTone && hasTone(untilTone)) return;
    }
    if (untilTone)
      assert.fail(
        `Model did not decode the ${untilTone} tone: ${JSON.stringify(mock.events)}`,
      );
  }
  async function activate(sid: string) {
    await signal(MICROPHONE_ON_TOPIC, sid);
    await until(() => announced() === sid, 2500);
  }
  let previous: string | undefined;
  for (const name of ['low', 'high'] as const) {
    const source = new AudioSource(48_000, 1, 40);
    const track = LocalAudioTrack.createAudioTrack('fixture-mic', source);
    let sid: string | undefined;
    try {
      sid = (await local.publishTrack(track, publish)).sid;
      assert.ok(sid);
      if (name === 'low') {
        await play(source, 2200);
        assert.equal(
          mock.observed('audio-tone'),
          false,
          'Publication alone must not grant audio forwarding',
        );
        await delay(140);
      }
      await activate(sid);
      if (previous) await signal(MICROPHONE_OFF_TOPIC, previous);
      await play(source, name === 'low' ? 400 : 1000, name);
      await signal(MICROPHONE_OFF_TOPIC, sid);
      if (name === 'low') {
        await delay(350);
        await play(source, 2200);
        assert.equal(
          hasTone('muted'),
          false,
          'The published track must stop forwarding after Mic off',
        );
      }
      previous = sid;
    } finally {
      if (sid) await local.unpublishTrack(sid);
      await track.close();
    }
  }
  assert.equal(mock.observed('early-audio'), false);
}

export async function verifyRoomMedia(
  python: string,
  liveKit: string,
  voice: boolean,
) {
  const mock = await provider(python, voice ? 'voice' : 'ok');
  const deviceToken = randomBytes(32).toString('hex');
  const workerToken = randomBytes(32).toString('hex');
  const gateway = createGateway({
    liveKitUrl: liveKit,
    apiKey: process.env['SKYDIVE_TEST_LIVEKIT_API_KEY'] ?? 'devkey',
    apiSecret: process.env['SKYDIVE_TEST_LIVEKIT_API_SECRET'] ?? 'secret',
    deviceToken,
    workerToken,
    modelDestination: mock.config.destination,
    allowMicrophone: voice,
  });
  const device = new Room();
  const source = new VideoSource(192, 80);
  const track = LocalVideoTrack.createVideoTrack('fixture-screen', source);
  const abort = new AbortController();
  let run: Promise<void> | undefined;
  try {
    await gateway.recover();
    gateway.server.listen(0, '127.0.0.1');
    await once(gateway.server, 'listening');
    const address = gateway.server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}`;
    const expect = mock.config.destination;
    const ticket = await readTicket(
      await call(url, deviceToken, '/v1/leases', 'POST'),
      liveKit,
      expect,
    );
    const workerTicket = await readTicket(
      await call(url, workerToken, '/v1/worker/claim', 'POST'),
      liveKit,
      expect,
    );
    run = runRoomWorker(url, workerToken, workerTicket, abort.signal, {
      model: mock.config,
    });
    void run.catch(() => {});
    await device.connect(ticket.url, ticket.token, {
      autoSubscribe: false,
      dynacast: false,
    });
    const local = device.localParticipant;
    assert.ok(local);
    await until(() => device.remoteParticipants.has('worker'));
    await delay(200);
    const challenge = randomBytes(16).toString('hex');
    const echo = await local.performRpc({
      destinationIdentity: 'worker',
      method: READY_METHOD,
      payload: challenge,
      responseTimeout: 4000,
    });
    assert.equal(echo, challenge);
    const path = `/v1/leases/${ticket.leaseId}`;
    assert.equal(
      (await call(url, deviceToken, path + '/start/' + challenge, 'POST'))
        .status,
      409,
    );
    assert.equal(mock.observed('offer'), false);
    if (!voice) {
      const denied = await fetch(url + path + '/start/' + challenge, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          'X-Skydive-Model-Destination': expect,
          'X-Skydive-Microphone': '1',
        },
      });
      assert.equal(denied.status, 409);
    }
    const deniedInk = await fetch(url + path + '/start/' + challenge, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'X-Skydive-Model-Destination': expect,
        'X-Skydive-Line-Ink': '1',
      },
    });
    assert.equal(deniedInk.status, 409);
    const started = await fetch(url + path + '/start/' + challenge, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'X-Skydive-Model-Destination': expect,
        ...(voice && { 'X-Skydive-Microphone': '1' }),
      },
    });
    assert.equal(started.status, 204);
    assert.equal(mock.observed('offer'), false);

    const previews: unknown[] = [];
    let priorResponseStarted = false;
    let microphoneReady = false;
    let audioSid: string | undefined;
    device.on(RoomEvent.DataReceived, (data, participant, _kind, topic) => {
      if (participant?.identity !== 'worker') return;
      const message = Buffer.from(data).toString();
      if (topic === MODEL_TEXT_TOPIC) previews.push(JSON.parse(message));
      if (
        topic === MODEL_RESPONSE_TOPIC &&
        JSON.parse(message).responseId === 'fixture_prior_layout'
      )
        priorResponseStarted = true;
      if (topic === MICROPHONE_READY_TOPIC)
        microphoneReady = message === ticket.leaseId;
      if (topic === MICROPHONE_ACTIVE_TOPIC) audioSid = message;
    });
    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_SCREENSHARE;
    options.videoCodec = VideoCodec.H264;
    options.simulcast = false;
    await local.publishTrack(track, options);
    let frames = 0;
    const observe = (frame: VideoFrame) =>
      tagFrame(frame, {
        leaseId: ticket.leaseId,
        frameId: ++frames,
        layout: priorResponseStarted ? 2 : 1,
        captureUs: frames * 100_000,
      });
    const announce = (reference: ReturnType<typeof observe>['reference']) =>
      local.publishData(Buffer.from(JSON.stringify(reference)), {
        reliable: true,
        topic: OBSERVATION_TOPIC,
        destination_identities: ['worker'],
      });
    async function pulse() {
      const next = observe(pattern(priorResponseStarted));
      await announce(next.reference);
      source.captureFrame(next.carrier);
    }
    await until(async () => {
      await pulse();
      return previews.length > 0;
    }, 14_000);
    assert.equal(mock.observed('early') || mock.observed('failed'), false);
    assert.deepEqual(
      mock.events.find(({ kind }) => kind === 'decoded'),
      { kind: 'decoded', width: 64, height: 48 },
    );
    assert.deepEqual(previews, [
      {
        leaseId: ticket.leaseId,
        text: 'Fixture decoded both patterns.',
        layout: 2,
      },
    ]);
    if (voice) {
      assert.ok(microphoneReady);
      await verifyMicrophone(local, mock, () => audioSid, pulse);
    } else assert.equal(microphoneReady, false);
    const marker = observe(
      new VideoFrame(
        new Uint8Array((64 * 48 * 3) / 2).fill(240),
        64,
        48,
        VideoBufferType.I420,
      ),
    );
    await announce(marker.reference);
    assert.equal((await call(url, deviceToken, path, 'DELETE')).status, 204);
    for (let index = 0; index < 4; index++) {
      source.captureFrame(marker.carrier);
      await delay(80);
    }
    assert.equal(mock.observed('tail-marker'), false);
    assert.equal((await call(url, workerToken, path)).status, 404);
  } finally {
    abort.abort();
    await device.disconnect();
    await run?.catch(() => {});
    await track.close(false);
    await source.close();
    await gateway.stop();
    await mock.stop();
  }
}
