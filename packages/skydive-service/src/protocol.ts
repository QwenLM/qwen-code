export const credentialPattern = /^[A-Za-z0-9_-]{32,128}$/;
export const leasePattern = /^[0-9a-f]{32}$/;
export const READY_METHOD = 'skydive.p3.ready';
export const FRAME_TOPIC = 'skydive.p3.first-frame';
export const OBSERVATION_TOPIC = 'skydive.p3.observation';
export const MODEL_TEXT_TOPIC = 'skydive.p3.model-text';
export const MODEL_LINE_TOPIC = 'skydive.p3.model-line';
// The 8 KiB command body also needs room for escaping and event metadata.
export const MAX_LINE_PACKET = 10 * 1024;
export const MODEL_RESPONSE_TOPIC = 'skydive.p3.model-response';
export const MODEL_CANCEL_TOPIC = 'skydive.p3.model-cancel';
export const MODEL_CANCELLED_TOPIC = 'skydive.p3.model-cancelled';
export const responseIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export function modelLineEvent(
  value: unknown,
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type } = value as { type?: unknown };
  return (
    type === 'response.created' ||
    type === 'response.text.delta' ||
    type === 'response.text.done' ||
    type === 'response.done' ||
    type === 'input_audio_buffer.speech_started'
  );
}
export const MICROPHONE_READY_TOPIC = 'skydive.p3.microphone-ready';
export const MICROPHONE_ON_TOPIC = 'skydive.p3.microphone-on';
export const MICROPHONE_ACTIVE_TOPIC = 'skydive.p3.microphone-active';
export const MICROPHONE_OFF_TOPIC = 'skydive.p3.microphone-off';
export const PLAYBACK_OFF_TOPIC = 'skydive.p5.playback-off';
export const MODEL_VOICE_TRACK = 'skydive-model-voice';
export const playbackPcm = /^[A-Za-z0-9+/]{2560}$/;
export const ROOM_MARKER = 'qwen-skydive-first-hop-v1';
const MODEL = 'qwen3.8-omni-flash-realtime';

export function bailianDestination(origin: string): string {
  const url = new URL(origin);
  if (
    url.protocol !== 'https:' ||
    !/^[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/i.test(
      url.hostname,
    ) ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Expected a registered Bailian workspace HTTPS origin');
  }
  url.pathname = '/api/v1/webrtc/realtime';
  url.searchParams.set('model', MODEL);
  return url.href;
}

export function roomName(leaseId: string): string {
  return 'skydive-' + leaseId;
}

export interface RoomTicket {
  leaseId: string;
  url: string;
  token: string;
  modelDestination?: string;
}

export function endpoint(value: string, secure: 'https:' | 'wss:'): string {
  const url = new URL(value);
  const local = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  const plain = secure === 'https:' ? 'http:' : 'ws:';
  if (
    (url.protocol !== secure && !(local && url.protocol === plain)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Expected a secure origin or an explicit loopback origin');
  }
  return url.origin;
}

export function call(
  origin: string,
  credential: string,
  path: string,
  method = 'GET',
  stop?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(3000);
  return fetch(origin + path, {
    method,
    redirect: 'error',
    cache: 'no-store',
    signal: stop ? AbortSignal.any([stop, deadline]) : deadline,
    headers: { Authorization: `Bearer ${credential}` },
  });
}

export async function readReply(response: Response): Promise<unknown> {
  const length = Number(response.headers.get('content-length'));
  if (
    !response.ok ||
    !Number.isInteger(length) ||
    length < 1 ||
    length > 8192
  ) {
    await response.body?.cancel();
    throw new Error('Invalid gateway reply');
  }
  return response.json();
}

export async function readTicket(
  response: Response,
  liveKitUrl: string,
  modelDestination?: string,
): Promise<RoomTicket> {
  const value = (await readReply(response)) as Partial<RoomTicket> | null;
  if (
    !value ||
    typeof value.leaseId !== 'string' ||
    !leasePattern.test(value.leaseId) ||
    value.url !== liveKitUrl ||
    value.modelDestination !== modelDestination ||
    typeof value.token !== 'string' ||
    value.token.length > 4096
  ) {
    throw new Error('Invalid room ticket');
  }
  return {
    leaseId: value.leaseId,
    url: value.url,
    token: value.token,
    modelDestination,
  };
}
