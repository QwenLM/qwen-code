import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AccessToken,
  RoomServiceClient,
  TrackSource,
  TwirpError,
} from 'livekit-server-sdk';
import {
  endpoint,
  credentialPattern,
  leasePattern,
  ROOM_MARKER,
  roomName,
} from './protocol.js';
import type { RoomTicket } from './protocol.js';

type Role = 'device' | 'worker';
type Phase = 'waiting' | 'ready' | 'streaming' | 'closing';
type Lease = {
  id: string;
  phase: Phase;
  until: number;
  atMost: number;
  claimed: boolean;
  revoked?: boolean;
  challenge?: string;
  workerUntil?: number;
  deviceSid?: string;
  microphone?: boolean;
  playback?: boolean;
  lineInk?: boolean;
};

const READY_SECONDS = 30;
const JOIN_SECONDS = 15;
const ACTIVE_SECONDS = 30;
const WORKER_MS = 5000;
const MAX_SESSION_MS = 120 * 60_000;

function expired(lease: Lease): boolean {
  const now = performance.now();
  return (
    lease.until <= now ||
    (lease.workerUntil !== undefined && lease.workerUntil <= now)
  );
}

export interface GatewayConfig {
  liveKitUrl: string;
  apiKey: string;
  apiSecret: string;
  deviceToken: string;
  workerToken: string;
  modelDestination?: string;
  allowMicrophone?: boolean;
  allowPlayback?: boolean;
  allowLineInk?: boolean;
}

export function createGateway(config: GatewayConfig) {
  const roomUrl = endpoint(config.liveKitUrl, 'wss:');
  if (
    (config.allowMicrophone || config.allowPlayback || config.allowLineInk) &&
    !config.modelDestination
  )
    throw new Error('Voice and line Ink require an enrolled model');
  if (
    !credentialPattern.test(config.deviceToken) ||
    !credentialPattern.test(config.workerToken) ||
    config.deviceToken === config.workerToken ||
    !config.apiKey ||
    !config.apiSecret
  ) {
    throw new Error(
      'Distinct gateway credentials and LiveKit credentials are required',
    );
  }
  const device = Buffer.from(`Bearer ${config.deviceToken}`);
  const worker = Buffer.from(`Bearer ${config.workerToken}`);
  const rooms = new RoomServiceClient(
    roomUrl,
    config.apiKey,
    config.apiSecret,
    { requestTimeout: 3 },
  );
  let lease: Lease | undefined;
  let cleanup: Promise<void> | undefined;
  let busy = false;
  let stopping = false;

  function authorize(request: IncomingMessage): Role | undefined {
    const actual = Buffer.from(request.headers.authorization ?? '');
    if (actual.length === device.length && timingSafeEqual(actual, device))
      return 'device';
    if (actual.length === worker.length && timingSafeEqual(actual, worker))
      return 'worker';
    return undefined;
  }

  async function ticket(current: Lease, role: Role): Promise<RoomTicket> {
    const ttl = Math.min(
      JOIN_SECONDS,
      Math.floor((current.until - performance.now()) / 1000),
    );
    if (ttl < 1) throw new Error('Lease lacks a join window');
    const token = new AccessToken(config.apiKey, config.apiSecret, {
      identity: role,
      ttl,
    });
    token.addGrant({
      room: roomName(current.id),
      roomJoin: true,
      canPublish: false,
      canSubscribe: role === 'worker',
      canPublishData: true,
    });
    return {
      leaseId: current.id,
      url: roomUrl,
      token: await token.toJwt(),
      modelDestination: config.modelDestination,
    };
  }

  async function deleteRoom(name: string) {
    try {
      await rooms.deleteRoom(name);
    } catch (error) {
      if (!(error instanceof TwirpError && error.code === 'not_found'))
        throw error;
    }
  }

  async function release(current: Lease) {
    current.phase = 'closing';
    await deleteRoom(roomName(current.id));
    lease = undefined;
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse) {
    const role = authorize(req);
    const method = req.method;
    const path = req.url ?? '';
    if (!role) return send(res, 401);
    if (
      req.headers['transfer-encoding'] ||
      Number(req.headers['content-length'] ?? 0) !== 0
    )
      return send(res, 400);
    const leasePath = lease && '/v1/leases/' + lease.id;
    if (busy && method === 'DELETE' && lease && path === leasePath) {
      lease.revoked = true;
      lease.phase = 'closing';
      return send(res, 202);
    }
    const heartbeat =
      method === 'POST' && leasePath && path === leasePath + '/heartbeat';
    if (method === 'GET' || heartbeat) {
      if (heartbeat && role !== 'worker') return send(res, 403);
      if (
        stopping ||
        !lease ||
        (!heartbeat && path !== leasePath) ||
        expired(lease)
      ) {
        return send(res, 404);
      }
      if (lease.phase === 'closing') return send(res, 503);
      if (heartbeat) {
        if (!lease.claimed) return send(res, 409);
        if (lease.workerUntil !== undefined)
          lease.workerUntil = performance.now() + WORKER_MS;
      }
      return send(res, 200, {
        phase: lease.phase,
        ...(lease.microphone && { microphone: true }),
        ...(lease.playback && { playback: true }),
        ...(lease.lineInk && { lineInk: true }),
      });
    }
    if (busy || stopping) return send(res, 503);

    busy = true;
    try {
      if (lease && expired(lease)) await release(lease);

      if (method === 'POST' && path === '/v1/leases') {
        if (role !== 'device') return send(res, 403);
        if (lease) return send(res, 409);
        const now = performance.now();
        const current: Lease = {
          id: randomUUID().replaceAll('-', ''),
          phase: 'closing',
          until: now + 1000,
          atMost: now + MAX_SESSION_MS,
          claimed: false,
        };
        lease = current;
        await rooms.createRoom({
          name: roomName(current.id),
          metadata: ROOM_MARKER,
          maxParticipants: 2,
          emptyTimeout: READY_SECONDS,
          departureTimeout: 5,
        });
        if (stopping || current.revoked) {
          await release(current);
          return send(res, 503);
        }
        current.phase = 'waiting';
        current.until = performance.now() + READY_SECONDS * 1000;
        return send(res, 201, await ticket(current, 'device'));
      }

      const current = lease;
      if (method === 'POST' && path === '/v1/worker/claim') {
        if (role !== 'worker') return send(res, 403);
        if (
          !current ||
          current.phase !== 'waiting' ||
          current.claimed ||
          current.until - performance.now() < 1000
        ) {
          return send(res, 204);
        }
        const credential = await ticket(current, 'worker');
        current.claimed = true;
        return send(res, 200, credential);
      }

      const [, prefix, resource, id, operation, challenge, extra] =
        path.split('/');
      if (
        prefix !== 'v1' ||
        resource !== 'leases' ||
        extra !== undefined ||
        !id ||
        !leasePattern.test(id)
      )
        return send(res, 404);
      if (!current || current.id !== id) return send(res, 404);
      if (!operation && method === 'DELETE') {
        await release(current);
        return send(res, 204);
      }
      if (current.phase === 'closing') return send(res, 404);
      if (method !== 'POST') return send(res, 404);

      if (operation === 'ready' && challenge && leasePattern.test(challenge)) {
        if (role !== 'worker') return send(res, 403);
        if (!current.claimed || current.phase !== 'waiting')
          return send(res, 409);
        const participant = await rooms.getParticipant(
          roomName(current.id),
          'device',
        );
        if (
          !participant.sid ||
          !participant.permission ||
          participant.permission.canPublish ||
          current.revoked ||
          expired(current)
        )
          return send(res, 409);
        current.deviceSid = participant.sid;
        current.challenge = challenge;
        current.phase = 'ready';
        current.workerUntil = performance.now() + WORKER_MS;
        return send(res, 200, { deviceSid: participant.sid });
      }

      if (operation === 'start' && challenge && leasePattern.test(challenge)) {
        if (role !== 'device') return send(res, 403);
        if (
          req.headers['x-skydive-model-destination'] !== config.modelDestination
        )
          return send(res, 409);
        const audio = req.headers['x-skydive-microphone'];
        if (audio !== undefined && (audio !== '1' || !config.allowMicrophone))
          return send(res, 409);
        const lineInk = req.headers['x-skydive-line-ink'];
        if (lineInk !== undefined && (lineInk !== '1' || !config.allowLineInk))
          return send(res, 409);
        const playback = req.headers['x-skydive-playback'];
        if (
          playback !== undefined &&
          (playback !== '1' || !config.allowPlayback || lineInk === '1')
        )
          return send(res, 409);
        if (current.phase !== 'ready' || current.challenge !== challenge)
          return send(res, 409);
        // A timeout after the SFU applies the grant must lead to deletion, not a retry
        // that leaves the device able to publish against a waiting lease.
        current.phase = 'closing';
        const participant = await rooms.getParticipant(
          roomName(current.id),
          'device',
        );
        if (
          participant.sid !== current.deviceSid ||
          current.revoked ||
          expired(current)
        ) {
          await release(current);
          return send(res, 409);
        }
        await rooms.updateParticipant(roomName(current.id), 'device', {
          permission: {
            canPublish: true,
            canPublishSources:
              audio === '1'
                ? [TrackSource.SCREEN_SHARE, TrackSource.MICROPHONE]
                : [TrackSource.SCREEN_SHARE],
            canSubscribe: playback === '1',
            canPublishData: true,
            canUpdateMetadata: false,
          },
        });
        if (playback === '1' && !current.revoked && !expired(current)) {
          await rooms.updateParticipant(roomName(current.id), 'worker', {
            permission: {
              canPublish: true,
              canPublishSources: [TrackSource.MICROPHONE],
              canSubscribe: true,
              canPublishData: true,
              canUpdateMetadata: false,
            },
          });
        }
        if (stopping || current.revoked || expired(current)) {
          await release(current);
          return send(res, 409);
        }
        current.phase = 'streaming';
        current.microphone = audio === '1';
        current.playback = playback === '1';
        current.lineInk = lineInk === '1';
        current.until = Math.min(
          performance.now() + ACTIVE_SECONDS * 1000,
          current.atMost,
        );
        return send(res, 204);
      }

      if (operation === 'renew' && challenge === undefined) {
        if (role !== 'device') return send(res, 403);
        if (current.phase !== 'streaming') return send(res, 409);
        current.until = Math.min(
          performance.now() + ACTIVE_SECONDS * 1000,
          current.atMost,
        );
        return send(res, 204);
      }

      return send(res, 404);
    } finally {
      busy = false;
    }
  }

  const server = createServer(
    {
      requestTimeout: 5000,
      headersTimeout: 4000,
      keepAliveTimeout: 2000,
      maxHeaderSize: 4096,
    },
    (req, res) => {
      void dispatch(req, res).catch(() => send(res, 503));
    },
  );
  const sweep = setInterval(() => {
    if (busy || !lease || (lease.phase !== 'closing' && !expired(lease)))
      return;
    busy = true;
    cleanup = release(lease)
      .catch(() => {})
      .finally(() => {
        busy = false;
        cleanup = undefined;
      });
  }, 500).unref();

  return {
    server,
    async recover() {
      for (const room of await rooms.listRooms()) {
        if (
          room.metadata === ROOM_MARKER &&
          /^skydive-[0-9a-f]{32}$/.test(room.name)
        ) {
          await deleteRoom(room.name);
        }
      }
    },
    async stop() {
      stopping = true;
      clearInterval(sweep);
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanup;
      if (lease) await release(lease);
    },
  };
}

function send(response: ServerResponse, status: number, body?: object) {
  response.statusCode = status;
  response.setHeader('Cache-Control', 'no-store, no-transform');
  if (!body) return response.end();
  response.setHeader('Content-Type', 'application/json');
  return response.end(JSON.stringify(body));
}
