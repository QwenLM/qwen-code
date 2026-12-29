import { dispose, VideoBufferType, VideoFrame } from '@livekit/rtc-node';
import { openRoomDevice } from './device.js';
import {
  bailianDestination,
  credentialPattern,
  endpoint,
  responseIdPattern,
} from './protocol.js';
import { validSize } from './room-observation.js';

const stop = new AbortController();
const finish = () => stop.abort();

function emit(event: object) {
  // LiveKit uses stdout. The native parent discards it and reads only this pipe.
  if (!process.stderr.write(JSON.stringify(event) + '\n')) finish();
}

try {
  const gateway = endpoint(process.env['SKYDIVE_GATEWAY_URL'] ?? '', 'https:');
  const liveKitUrl = endpoint(process.env['SKYDIVE_LIVEKIT_URL'] ?? '', 'wss:');
  const credential = process.env['SKYDIVE_DEVICE_TOKEN'] ?? '';
  const host = process.env['SKYDIVE_MODEL_API_HOST'];
  const microphone = process.env['SKYDIVE_DEVICE_MICROPHONE'] === '1';
  const playback = process.env['SKYDIVE_DEVICE_PLAYBACK'] === '1';
  const lineInk = process.env['SKYDIVE_DEVICE_LINE_INK'] === '1';
  if (
    !credentialPattern.test(credential) ||
    ((microphone || playback || lineInk) && !host) ||
    (playback && lineInk) ||
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0'
  )
    throw new Error('Invalid device configuration');

  let ready = false;
  let inFlight = false;
  // Format, width, height, layout generation, and monotonic microseconds.
  const header = Buffer.alloc(17);
  let headerBytes = 0;
  let pixels: Buffer | undefined;
  let pixelsRead = 0;
  let receivedAt = 0;
  let width = 0;
  let height = 0;
  let layout = 0;
  let captureUs = 0;
  let format = 0;
  const device = openRoomDevice(
    {
      gateway,
      liveKitUrl,
      credential,
      modelDestination: host ? bailianDestination(host) : undefined,
      microphone,
      playback,
      lineInk,
    },
    stop.signal,
    (event) => {
      if (event.kind === 'ready') ready = true;
      if (event.kind === 'playback' && process.stderr.writableLength) return;
      emit(event);
    },
  );
  const { signal } = device;
  const requestedStop = new Error('Room sharing stopped by the host');
  const requestStop = () => {
    if (!signal.aborted) stop.abort(requestedStop);
  };
  signal.addEventListener(
    'abort',
    () => {
      process.stdin.pause();
      setTimeout(() => process.exit(1), 4000).unref();
    },
    { once: true },
  );
  for (const name of ['SIGINT', 'SIGTERM'] as const)
    process.once(name, requestStop);
  process.stdin.once('end', () => {
    if (headerBytes === 0) requestStop();
    else finish();
  });
  process.stdin.once('error', finish);
  process.stderr.once('error', finish);
  function consumed(result: Promise<void>) {
    inFlight = true;
    void result
      .then(() => {
        inFlight = false;
        if (!signal.aborted) emit({ kind: 'consumed' });
      })
      .catch(finish);
  }
  process.stdin.on('data', (chunk: Buffer) => {
    if (!ready || signal.aborted || inFlight) return finish();
    let offset = 0;
    if (!pixels) {
      if (!headerBytes) receivedAt = performance.now();
      offset = Math.min(header.length - headerBytes, chunk.length);
      chunk.copy(header, headerBytes, 0, offset);
      headerBytes += offset;
      if (headerBytes < header.length) return;
      format = header[0]!;
      width = header.readUInt16BE(1);
      height = header.readUInt16BE(3);
      layout = header.readUInt32BE(5);
      captureUs = Number(header.readBigUInt64BE(9));
      if (!layout || !Number.isSafeInteger(captureUs)) return finish();
      if (format === 0x11 || format === 0x12) {
        if (!validSize(width, height) || captureUs < 1) return finish();
        pixels = Buffer.allocUnsafeSlow(
          width * height * (format === 0x11 ? 1.5 : 4),
        );
      } else if (format === 0x31) {
        if (
          !host ||
          width < 1 ||
          width > 128 ||
          height !== 0 ||
          layout !== 1 ||
          captureUs !== 0
        )
          return finish();
        pixels = Buffer.allocUnsafe(width);
      } else if (
        format === 0x32 &&
        playback &&
        layout === 1 &&
        width === 0 &&
        height === 0 &&
        captureUs === 0 &&
        offset === chunk.length
      ) {
        headerBytes = 0;
        consumed(device.mutePlayback());
        return;
      } else if (microphone && width === 0 && height === 0) {
        if (
          (format === 0x21 || format === 0x22) &&
          captureUs === 0 &&
          offset === chunk.length
        ) {
          headerBytes = 0;
          consumed(
            format === 0x21
              ? device.startMicrophone(layout)
              : device.stopMicrophone(layout),
          );
          return;
        }
        if (format !== 0x23 || captureUs < 1) return finish();
        pixels = Buffer.allocUnsafe(1920);
      } else {
        return finish();
      }
    }
    if (chunk.length - offset > pixels.length - pixelsRead) return finish();
    pixelsRead += chunk.copy(pixels, pixelsRead, offset);
    if (pixelsRead < pixels.length) return;

    const body = pixels;
    pixels = undefined;
    pixelsRead = 0;
    headerBytes = 0;
    if (format === 0x31) {
      const id = body.toString('utf8');
      if (!responseIdPattern.test(id)) return finish();
      consumed(device.cancelResponse(id));
      return;
    }
    consumed(
      format === 0x23
        ? device.pushMicrophone(body, layout, captureUs, receivedAt)
        : device.push(
            new VideoFrame(
              body,
              width,
              height,
              format === 0x11 ? VideoBufferType.NV12 : VideoBufferType.BGRA,
            ),
            receivedAt,
            layout,
            captureUs,
          ),
    );
  });
  await device.done.catch((error: unknown) => {
    if (
      signal.reason === requestedStop &&
      (error === requestedStop ||
        (error instanceof Error &&
          error.name === 'AbortError' &&
          error.cause === requestedStop))
    )
      return;
    throw error;
  });
  if (signal.reason !== requestedStop) process.exitCode = 1;
} catch {
  process.exitCode = 1;
} finally {
  finish();
  await dispose();
}
