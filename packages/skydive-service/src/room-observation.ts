import { randomBytes } from 'node:crypto';
import { VideoBufferType, VideoFrame } from '@livekit/rtc-node';

const CELL = 8;
const COLUMNS = 24;
const TAG_BYTES = 12;
const MARKER_ROWS = (TAG_BYTES * 8) / COLUMNS;
export const MARKER_HEIGHT = CELL * MARKER_ROWS;
const MARKER_WIDTH = CELL * COLUMNS;
export const MAX_WIDTH = 1920;
export const MAX_HEIGHT = 1080 - MARKER_HEIGHT;
const MAX_WAIT_MS = 500;
export const observationTag = /^[a-f0-9]{24}$/;

export interface RoomObservation {
  leaseId: string;
  frameId: number;
  layout: number;
  captureUs: number;
  width: number;
  height: number;
  tag: string;
}

export function validSize(width: number, height: number) {
  return (
    width >= 2 &&
    width <= MAX_WIDTH &&
    height >= 2 &&
    height <= MAX_HEIGHT &&
    width % 2 === 0 &&
    height % 2 === 0
  );
}

export function readObservation(
  data: Uint8Array,
  leaseId: string,
): RoomObservation | undefined {
  if (data.length > 256) return;
  try {
    const value: unknown = JSON.parse(Buffer.from(data).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const packet = value as RoomObservation;
    const { width, height, frameId, layout, captureUs, tag } = packet;
    if (
      Object.keys(packet).length !== 7 ||
      packet.leaseId !== leaseId ||
      typeof tag !== 'string' ||
      !observationTag.test(tag) ||
      !Number.isSafeInteger(frameId) ||
      frameId < 1 ||
      !Number.isSafeInteger(captureUs) ||
      captureUs < 1 ||
      !Number.isInteger(layout) ||
      layout < 1 ||
      layout > 0xffffffff ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      !validSize(width, height)
    )
      return;
    return packet;
  } catch {
    return;
  }
}

export function tagFrame(
  pixels: VideoFrame,
  authority: Pick<
    RoomObservation,
    'leaseId' | 'frameId' | 'layout' | 'captureUs'
  >,
) {
  const { width, height } = pixels;
  if (!validSize(width, height))
    throw new Error('Invalid observation dimensions');
  const mark = randomBytes(TAG_BYTES);
  const reference = { ...authority, width, height, tag: mark.toString('hex') };
  const carrier = resizeCanvas(
    pixels,
    Math.max(width, MARKER_WIDTH),
    height + MARKER_HEIGHT,
  );
  for (let bit = 0; bit < TAG_BYTES * 8; bit++) {
    const x = (bit % COLUMNS) * CELL;
    const y = height + Math.floor(bit / COLUMNS) * CELL;
    const luminance = mark[bit >> 3]! & (128 >> bit % 8) ? 224 : 32;
    for (let row = y; row < y + CELL; row++) {
      const start = row * carrier.width + x;
      carrier.data.fill(luminance, start, start + CELL);
    }
  }
  return { reference, carrier };
}

function asI420(video: VideoFrame) {
  return video.type === VideoBufferType.I420
    ? video
    : video.convert(VideoBufferType.I420);
}

// The original picture stays at the top left. Only padding and the marker are removed.
function resizeCanvas(video: VideoFrame, width: number, height: number) {
  const input = asI420(video);
  const pixels = new Uint8Array(width * height * 1.5).fill(128);
  pixels.fill(16, 0, width * height);
  let sourceOffset = 0;
  let targetOffset = 0;
  for (const divisor of [1, 2, 2]) {
    const pitch = input.width / divisor;
    const stride = width / divisor;
    const rows = Math.min(input.height, height) / divisor;
    const count = Math.min(pitch, stride);
    for (let row = 0; row < rows; row++) {
      const from = sourceOffset + row * pitch;
      pixels.set(
        input.data.subarray(from, from + count),
        targetOffset + row * stride,
      );
    }
    sourceOffset += pitch * (input.height / divisor);
    targetOffset += stride * (height / divisor);
  }
  return new VideoFrame(pixels, width, height, VideoBufferType.I420);
}

function frameTag(frame: VideoFrame) {
  const { width, height, data } = frame;
  if (
    width < MARKER_WIDTH ||
    width > MAX_WIDTH ||
    height < MARKER_HEIGHT + 2 ||
    height > MAX_HEIGHT + MARKER_HEIGHT ||
    width % 2 ||
    height % 2
  )
    return;
  const marker = Buffer.alloc(TAG_BYTES);
  for (let bit = 0; bit < TAG_BYTES * 8; bit++) {
    const x = (bit % COLUMNS) * CELL + 2;
    const y = height - MARKER_HEIGHT + Math.floor(bit / COLUMNS) * CELL + 2;
    let sum = 0;
    for (let row = y; row < y + 4; row++) {
      for (let col = x; col < x + 4; col++) sum += data[row * width + col]!;
    }
    if (sum > 80 * 16 && sum < 175 * 16) return;
    if (sum >= 175 * 16) marker[bit >> 3]! |= 128 >> bit % 8;
  }
  return marker.toString('hex');
}

export function joinObservations(
  deliver: (frame: VideoFrame, reference: RoomObservation) => void,
  now = () => performance.now(),
) {
  const refs = new Map<string, { value: RoomObservation; time: number }>();
  const frames = new Map<string, { value: VideoFrame; time: number }>();
  const retired = new Set<string>();
  let lastDelivered = 0;
  let newestReference = 0;
  let newestCapture = 0;
  let layout = 0;
  let closed = false;

  function discard(tag: string) {
    refs.delete(tag);
    frames.delete(tag);
    retired.add(tag);
    if (retired.size > 32) retired.delete(retired.values().next().value!);
  }

  function trim<T>(
    map: Map<string, { value: T; time: number }>,
    limit: number,
  ) {
    const deadline = now() - MAX_WAIT_MS;
    for (const [tag, entry] of map) {
      if (entry.time < deadline || map.size > limit) discard(tag);
    }
  }

  function pair(tag: string) {
    trim(refs, 12);
    trim(frames, 3);
    const frame = frames.get(tag)?.value;
    const reference = refs.get(tag)?.value;
    if (!frame || !reference) return;
    discard(tag);
    if (
      reference.layout !== layout ||
      reference.frameId <= lastDelivered ||
      frame.width !== Math.max(reference.width, MARKER_WIDTH) ||
      frame.height !== reference.height + MARKER_HEIGHT
    )
      return;
    lastDelivered = reference.frameId;
    deliver(resizeCanvas(frame, reference.width, reference.height), reference);
  }

  return {
    get layout() {
      return layout;
    },
    get latestFrameId() {
      return newestReference;
    },
    metadata(reference: RoomObservation) {
      if (
        closed ||
        retired.has(reference.tag) ||
        reference.frameId <= newestReference ||
        reference.captureUs <= newestCapture ||
        reference.layout < layout
      )
        return;
      newestReference = reference.frameId;
      newestCapture = reference.captureUs;
      if (reference.layout > layout) {
        layout = reference.layout;
        for (const tag of refs.keys()) discard(tag);
      }
      refs.set(reference.tag, { value: reference, time: now() });
      pair(reference.tag);
    },
    video(frame: VideoFrame) {
      if (closed) return;
      const pixels = asI420(frame);
      const tag = frameTag(pixels);
      if (!tag || retired.has(tag)) return;
      if (!frames.has(tag)) frames.set(tag, { value: pixels, time: now() });
      pair(tag);
    },
    close() {
      closed = true;
      refs.clear();
      frames.clear();
      retired.clear();
    },
  };
}
