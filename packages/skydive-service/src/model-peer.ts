import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AudioFrame, VideoBufferType } from '@livekit/rtc-node';
import type { VideoFrame } from '@livekit/rtc-node';
import {
  fixtureOrigin,
  MAX_ACTION_PACKET,
  parseActionFeedbackAck,
} from './action-feedback.js';
import type { ActionFeedback, ActionFeedbackAck } from './action-feedback.js';
import { modelLineEvent, playbackPcm, responseIdPattern } from './protocol.js';
import { observationTag } from './room-observation.js';

const SDP_LIMIT = 128 * 1024;
const MESSAGE_LIMIT = SDP_LIMIT * 2 + 512;
const entry = fileURLToPath(new URL('../model/peer.py', import.meta.url));
export interface ModelPeerConfig {
  destination: string;
  key: string;
  python: string;
  microphone?: boolean;
  playback?: boolean;
  lineInk?: boolean;
  actionFixture?: boolean;
}

function validSdp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value) <= SDP_LIMIT &&
    /^v=0\r?\n/.test(value) &&
    !value.includes('\0') &&
    ['audio', 'video', 'application'].every((kind) =>
      value.split(/\r?\n/).some((line) => line.startsWith(`m=${kind} `)),
    )
  );
}

async function exchange(
  config: ModelPeerConfig,
  offer: string,
  scope: AbortSignal,
) {
  if (process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') {
    throw new Error('Model SDP requires TLS verification');
  }
  const response = await fetch(config.destination, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${config.key}`,
      'Content-Type': 'application/sdp',
    },
    signal: AbortSignal.any([scope, AbortSignal.timeout(12_000)]),
    body: offer,
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('Model rejected the SDP exchange');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > SDP_LIMIT)
        throw new Error('Model answer exceeded the SDP limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const answer = Buffer.concat(chunks, length).toString('utf8');
  if (!validSdp(answer)) throw new Error('Model returned invalid SDP');
  return answer;
}

export function openModelPeer(
  config: ModelPeerConfig,
  scope: AbortSignal,
  onText: (text: string, layout: number) => void,
  failed: () => void,
  onReady?: () => void,
  responses?: {
    target(id: string | null): void;
    cancelled(id: string): void;
    line?(layout: number, event: Record<string, unknown>): void;
    playback?(frame: AudioFrame): void;
    actionAck?(ack: ActionFeedbackAck, marker: unknown): void;
    actionReady?(): void;
    actionFrame?(marker: string): void;
  },
) {
  if (
    scope.aborted ||
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0' ||
    !isAbsolute(config.python) ||
    !/^[\x21-\x7e]{1,4096}$/.test(config.key) ||
    (config.actionFixture &&
      (!fixtureOrigin(config.destination, 'http:') ||
        config.microphone ||
        config.playback ||
        config.lineInk))
  ) {
    throw new Error('Model transport configuration unavailable');
  }
  const child = spawn(
    config.python,
    [
      '-I',
      '-u',
      entry,
      ...(config.microphone ? ['--microphone'] : []),
      ...(config.playback ? ['--playback'] : []),
      ...(config.lineInk ? ['--line-ink'] : []),
      ...(config.actionFixture ? ['--action-fixture'] : []),
    ],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin' },
    },
  );
  const cancellation = new AbortController();
  const signal = AbortSignal.any([scope, cancellation.signal]);
  let asked = false;
  let answering = false;
  let ready = false;
  let actionReady = false;
  let writing = false;
  let nextFrame = 0;
  let microphone = false;
  let generation = 0;
  let pendingGate = false;
  let target: string | null = null;
  let cancelling: string | undefined;
  let pendingCancel: string | undefined;
  let pendingMute = false;
  const actionFeedbackQueue: Buffer[] = [];
  let muted = false;
  let cancelBy = 0;
  let cancelDeadline: ReturnType<typeof setTimeout> | undefined;
  let audio: { bytes: Buffer; until: number } | undefined;
  let pending = Buffer.alloc(0);
  let escalation: ReturnType<typeof setTimeout> | undefined;

  const close = () => {
    if (cancellation.signal.aborted) return;
    cancellation.abort();
    audio = undefined;
    scope.removeEventListener('abort', close);
    clearTimeout(deadline);
    clearTimeout(cancelDeadline);
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      escalation = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL');
      }, 1000).unref();
    }
  };
  const fail = () => {
    if (signal.aborted) return;
    close();
    failed();
  };
  const deadline = setTimeout(fail, 18_000).unref();
  scope.addEventListener('abort', close, { once: true });

  const reaped = new Promise<void>((resolve) => {
    child.once('close', () => {
      fail();
      clearTimeout(escalation);
      resolve();
    });
  });
  child.once('error', fail);
  child.stdin.on('error', fail);

  function send(kind: number, bytes: Buffer) {
    if (signal.aborted) return;
    writing = true;
    const header = Buffer.alloc(5);
    header.writeUInt8(kind);
    header.writeUInt32BE(bytes.length, 1);
    child.stdin.cork();
    child.stdin.write(header);
    child.stdin.write(bytes, (error) => {
      writing = false;
      if (error) fail();
      else drainControlAndAudio();
    });
    child.stdin.uncork();
  }

  function drainControlAndAudio() {
    if (signal.aborted || !ready || writing) return;
    if (pendingGate) {
      pendingGate = false;
      const gate = Buffer.alloc(5);
      gate.writeUInt32BE(generation);
      gate[4] = Number(microphone);
      send(3, gate);
    } else if (pendingMute) {
      pendingMute = false;
      send(6, Buffer.of(0));
    } else if (pendingCancel) {
      if (performance.now() >= cancelBy) return fail();
      const id = pendingCancel;
      pendingCancel = undefined;
      send(4, Buffer.from(id));
    } else if (actionFeedbackQueue.length) {
      send(7, actionFeedbackQueue.shift()!);
    } else if (audio) {
      const next = audio;
      audio = undefined;
      if (microphone && performance.now() <= next.until) send(2, next.bytes);
    }
  }

  async function offer(sdp: string) {
    try {
      const answer = await exchange(config, sdp, signal);
      if (!signal.aborted) {
        answering = true;
        send(0, Buffer.from(answer));
      }
    } catch {
      fail();
    }
  }

  child.stdout.on('data', (bytes: Buffer) => {
    if (signal.aborted) return;
    if (pending.length + bytes.length > MESSAGE_LIMIT) return fail();
    pending = Buffer.concat([pending, bytes]);
    let end: number;
    while (!signal.aborted && (end = pending.indexOf(10)) !== -1) {
      const line = pending.subarray(0, end);
      pending = pending.subarray(end + 1);
      try {
        const message = JSON.parse(line.toString('utf8')) as {
          kind?: unknown;
          sdp?: unknown;
          text?: unknown;
          responseId?: unknown;
          event?: unknown;
          layout?: unknown;
          pcm?: unknown;
          marker?: unknown;
        };
        if (message.kind === 'offer' && !asked && validSdp(message.sdp)) {
          asked = true;
          void offer(message.sdp);
        } else if (message.kind === 'ready' && answering && !ready) {
          ready = true;
          clearTimeout(deadline);
          onReady?.();
        } else if (
          message.kind === 'playback' &&
          config.playback &&
          ready &&
          typeof message.pcm === 'string' &&
          message.pcm.length === 2560 &&
          playbackPcm.test(message.pcm)
        ) {
          if (!muted && !cancelling) {
            const pcm = Buffer.from(message.pcm, 'base64');
            const samples = new Int16Array(960);
            for (let index = 0; index < samples.length; index++)
              samples[index] = pcm.readInt16LE(index * 2);
            responses?.playback?.(new AudioFrame(samples, 48_000, 1, 960));
          }
        } else if (
          message.kind === 'lineInk' &&
          config.lineInk &&
          ready &&
          typeof message.layout === 'number' &&
          Number.isInteger(message.layout) &&
          message.layout > 0 &&
          message.layout <= 0xffff_ffff &&
          modelLineEvent(message.event)
        ) {
          if (!cancelling) responses?.line?.(message.layout, message.event);
        } else if (
          message.kind === 'actionReady' &&
          config.actionFixture &&
          ready &&
          !actionReady
        ) {
          actionReady = true;
          responses?.actionReady?.();
        } else if (
          message.kind === 'actionFrame' &&
          config.actionFixture &&
          actionReady &&
          typeof message.marker === 'string' &&
          observationTag.test(message.marker)
        ) {
          responses?.actionFrame?.(message.marker);
        } else if (
          message.kind === 'actionAck' &&
          config.actionFixture &&
          actionReady &&
          !cancelling
        ) {
          responses?.actionAck?.(
            parseActionFeedbackAck(message.event),
            message.marker,
          );
        } else if (
          message.kind === 'responseTarget' &&
          ready &&
          !cancelling &&
          (message.responseId === null ||
            (typeof message.responseId === 'string' &&
              responseIdPattern.test(message.responseId)))
        ) {
          target = message.responseId;
          responses?.target(target);
        } else if (
          message.kind === 'responseCancelled' &&
          cancelling &&
          !pendingCancel &&
          performance.now() < cancelBy &&
          message.responseId === cancelling
        ) {
          const id = cancelling;
          cancelling = undefined;
          clearTimeout(cancelDeadline);
          responses?.cancelled(id);
        } else if (
          message.kind === 'text' &&
          ready &&
          typeof message.layout === 'number' &&
          Number.isInteger(message.layout) &&
          message.layout > 0 &&
          message.layout <= 0xffff_ffff &&
          typeof message.text === 'string'
        ) {
          const text = message.text
            .replace(/[\p{Cc}\p{Cf}]/gu, '')
            .trim()
            .slice(0, 500);
          if (text && !cancelling) onText(text, message.layout);
        } else fail();
      } catch {
        fail();
      }
    }
  });

  return {
    sendActionFeedback(event: ActionFeedback, marker?: string) {
      if (
        !config.actionFixture ||
        !actionReady ||
        signal.aborted ||
        cancelling ||
        actionFeedbackQueue.length >= 4
      )
        return false;
      if (
        event.type === 'input.resume'
          ? !marker || !observationTag.test(marker)
          : marker !== undefined
      )
        return false;
      const payload = Buffer.from(JSON.stringify({ ...event, marker }));
      if (payload.length > MAX_ACTION_PACKET) return false;
      actionFeedbackQueue.push(payload);
      drainControlAndAudio();
      return true;
    },
    mutePlayback() {
      if (!config.playback || muted || !ready || signal.aborted) return;
      muted = pendingMute = true;
      drainControlAndAudio();
    },
    cancelResponse(id: string) {
      if (signal.aborted || !ready || cancelling || target !== id || microphone)
        return false;
      target = null;
      cancelling = pendingCancel = id;
      cancelBy = performance.now() + 2400;
      cancelDeadline = setTimeout(fail, 2400).unref();
      drainControlAndAudio();
      return true;
    },
    setMicrophone(enabled: boolean) {
      if (
        signal.aborted ||
        !ready ||
        !config.microphone ||
        microphone === enabled ||
        (enabled && cancelling)
      )
        return;
      if (generation === 0xffff_ffff) return fail();
      generation++;
      microphone = enabled;
      audio = undefined;
      pendingGate = true;
      drainControlAndAudio();
    },
    pushAudio(frame: AudioFrame) {
      if (
        signal.aborted ||
        !microphone ||
        frame.sampleRate !== 48_000 ||
        frame.channels !== 1 ||
        frame.samplesPerChannel !== 960 ||
        frame.data.length !== 960
      )
        return;
      const bytes = Buffer.allocUnsafe(4 + frame.data.byteLength);
      bytes.writeUInt32BE(generation);
      for (let sample = 0; sample < frame.data.length; sample++)
        bytes.writeInt16LE(frame.data[sample]!, 4 + sample * 2);
      audio = { bytes, until: performance.now() + 60 };
      drainControlAndAudio();
    },
    push(frame: VideoFrame, layout = 1) {
      const now = performance.now();
      if (signal.aborted || !ready || writing || now < nextFrame) return false;
      const { width, height } = frame;
      if (
        width < 2 ||
        height < 2 ||
        width > 1920 ||
        height > 1080 ||
        width % 2 ||
        height % 2 ||
        !Number.isInteger(layout) ||
        layout < 1 ||
        layout > 0xffffffff
      )
        return false;
      const pixels =
        frame.type === VideoBufferType.I420
          ? frame.data
          : frame.convert(VideoBufferType.I420).data;
      if (pixels.length !== (width * height * 3) / 2) return false;
      const packet = Buffer.allocUnsafe(8 + pixels.length);
      packet.writeUInt32BE(layout, 0);
      packet.writeUInt16BE(width, 4);
      packet.writeUInt16BE(height, 6);
      packet.set(pixels, 8);
      nextFrame = now + 125;
      send(5, packet);
      return true;
    },
    async close() {
      close();
      await reaped;
    },
  };
}
