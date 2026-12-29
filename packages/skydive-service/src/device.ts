import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AudioFrame,
  AudioSource,
  AudioStream,
  DataPacketKind,
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  RoomEvent,
  RpcError,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  VideoCodec,
  VideoSource,
} from '@livekit/rtc-node';
import type { RemoteTrackPublication, VideoFrame } from '@livekit/rtc-node';
import {
  ACTION_FEEDBACK_ACK_TOPIC,
  ACTION_FEEDBACK_READY_TOPIC,
  ACTION_FEEDBACK_TOPIC,
  ACTION_OBSERVATION_TOPIC,
  loopbackActionFixture,
  parseActionFeedback,
  parseActionFeedbackAck,
  readActionPacket,
} from './action-feedback.js';
import type { ActionFeedback, ActionFeedbackAck } from './action-feedback.js';
import {
  call,
  FRAME_TOPIC,
  leasePattern,
  MICROPHONE_ACTIVE_TOPIC,
  MICROPHONE_OFF_TOPIC,
  MICROPHONE_ON_TOPIC,
  MICROPHONE_READY_TOPIC,
  MAX_LINE_PACKET,
  MODEL_CANCEL_TOPIC,
  MODEL_CANCELLED_TOPIC,
  MODEL_LINE_TOPIC,
  MODEL_RESPONSE_TOPIC,
  MODEL_TEXT_TOPIC,
  MODEL_VOICE_TRACK,
  modelLineEvent,
  OBSERVATION_TOPIC,
  PLAYBACK_OFF_TOPIC,
  READY_METHOD,
  readReply,
  responseIdPattern,
  roomName,
} from './protocol.js';
import { readObservation, tagFrame } from './room-observation.js';
import type { RoomObservation } from './room-observation.js';

export interface RoomDeviceConfig {
  gateway: string;
  credential: string;
  liveKitUrl: string;
  modelDestination?: string;
  microphone?: boolean;
  playback?: boolean;
  lineInk?: boolean;
  actionFixture?: boolean;
}

export type RoomDeviceEvent =
  | { kind: 'ready' }
  | { kind: 'observed'; width: number; height: number; layout: number }
  | { kind: 'microphoneReady' }
  | { kind: 'microphoneActive' | 'microphoneStopped'; epoch: number }
  | { kind: 'responseTarget'; responseId: string | null }
  | { kind: 'responseCancelled'; responseId: string }
  | { kind: 'playbackReady' | 'playbackEnded' }
  | { kind: 'playback'; seq: number; sentAt: number; pcm: string }
  | { kind: 'lineInk'; layout: number; event: Record<string, unknown> }
  | { kind: 'fixtureActionAck'; event: ActionFeedbackAck }
  | { kind: 'fixtureObservation'; frameId: number }
  | { kind: 'fixtureFirstHop'; frameId: number }
  | { kind: 'fixtureActionReady' }
  | { kind: 'text'; text: string; layout: number };

export function openRoomDevice(
  {
    gateway,
    credential,
    liveKitUrl,
    modelDestination,
    microphone,
    playback,
    lineInk,
    actionFixture,
  }: RoomDeviceConfig,
  stop: AbortSignal,
  emit: (event: RoomDeviceEvent) => void,
) {
  if (
    actionFixture &&
    !loopbackActionFixture(gateway, liveKitUrl, modelDestination)
  )
    throw new Error('Action feedback requires a loopback fixture');
  const room = new Room();
  const controller = new AbortController();
  const signal = AbortSignal.any([stop, controller.signal]);
  const finish = () => controller.abort();
  let leasePath: string | undefined;
  let leaseId: string | undefined;
  let revocation: Promise<unknown> | undefined;
  const revoke = () => {
    if (leasePath) {
      revocation ??= call(gateway, credential, leasePath, 'DELETE').catch(
        () => {},
      );
    }
    return revocation;
  };
  signal.addEventListener('abort', revoke, { once: true });
  let workerSid: string | undefined;
  let source: VideoSource | undefined;
  let track: LocalVideoTrack | undefined;
  let observed = false;
  let lastFrame = -Infinity;
  let grant = false;
  let nextFrameId = 0;
  let lastCaptureUs = 0;
  let lastLayout = 0;
  let acknowledgedLayout = 0;
  const fixtureObservations = new Map<number, number>();
  let fixtureReady = false;
  const recent = new Map<number, RoomObservation>();
  let microphoneReady = false;
  let microphoneEpoch = 0;
  let target: string | null = null;
  let cancelling: string | undefined;
  let playbackMuted = false;
  let playbackSid: string | undefined;
  let playbackReader: (() => void) | undefined;
  let playbackSeq = 0;
  let playbackTrack: RemoteTrackPublication | undefined;
  let audio:
    | {
        epoch: number;
        track: LocalAudioTrack;
        source: AudioSource;
        sid?: string;
        active: boolean;
        lastCaptureUs: number;
      }
    | undefined;

  function selectPlayback() {
    if (!playback || !grant || !observed || playbackMuted || signal.aborted)
      return;
    const worker = room.remoteParticipants.get('worker');
    if (!worker || worker.sid !== workerSid) return;
    const tracks = [...worker.trackPublications.values()];
    if (!tracks.length) return;
    const output = tracks[0]!;
    if (
      tracks.length !== 1 ||
      !output.sid ||
      output.kind !== TrackKind.KIND_AUDIO ||
      output.source !== TrackSource.SOURCE_MICROPHONE ||
      output.name !== MODEL_VOICE_TRACK ||
      output.mimeType?.toLowerCase() !== 'audio/opus' ||
      (playbackSid && playbackSid !== output.sid)
    )
      return finish();
    if (!playbackTrack) {
      playbackSid = output.sid;
      playbackTrack = output as RemoteTrackPublication;
      playbackTrack.setSubscribed(true);
    }
  }

  function retirePlayback(notifyWorker = false) {
    if (!playback || playbackMuted) return;
    playbackMuted = true;
    playbackReader?.();
    playbackReader = undefined;
    if (!signal.aborted) {
      playbackTrack?.setSubscribed(false);
      emit({ kind: 'playbackEnded' });
      if (notifyWorker) void sendPlaybackOff().catch(finish);
    }
  }

  function receivePreview(data: Uint8Array, topic: string | undefined) {
    if (topic === ACTION_FEEDBACK_READY_TOPIC) {
      if (
        actionFixture &&
        leaseId &&
        !fixtureReady &&
        Buffer.from(data).toString() === leaseId
      ) {
        fixtureReady = true;
        if (observed) emit({ kind: 'fixtureActionReady' });
      }
      return;
    }
    if (topic === ACTION_FEEDBACK_ACK_TOPIC) {
      if (actionFixture && observed && fixtureReady && leaseId) {
        const event = parseActionFeedbackAck(readActionPacket(data, leaseId));
        emit({ kind: 'fixtureActionAck', event });
      }
      return;
    }
    if (topic === MODEL_LINE_TOPIC) {
      if (!lineInk || !observed || !leaseId || cancelling) return;
      if (data.length > MAX_LINE_PACKET) return finish();
      const packet = JSON.parse(Buffer.from(data).toString('utf8')) as {
        leaseId?: unknown;
        layout?: unknown;
        event?: unknown;
      } | null;
      if (packet?.leaseId !== leaseId) return;
      if (!modelLineEvent(packet.event) || typeof packet.layout !== 'number')
        return finish();
      if (
        packet.layout === lastLayout &&
        packet.layout === acknowledgedLayout
      ) {
        emit({ kind: 'lineInk', layout: packet.layout, event: packet.event });
      }
      return;
    }
    if (data.length > 4096) return;
    if (
      microphone &&
      topic === MICROPHONE_READY_TOPIC &&
      !microphoneReady &&
      leaseId &&
      Buffer.from(data).toString() === leaseId
    ) {
      microphoneReady = true;
      if (observed) emit({ kind: 'microphoneReady' });
      return;
    }
    if (
      topic === MICROPHONE_ACTIVE_TOPIC &&
      audio?.sid &&
      !audio.active &&
      Buffer.from(data).toString() === audio.sid
    ) {
      audio.active = true;
      emit({ kind: 'microphoneActive', epoch: audio.epoch });
      return;
    }
    if (
      leaseId &&
      (topic === FRAME_TOPIC ||
        (topic === ACTION_OBSERVATION_TOPIC && actionFixture))
    ) {
      const received = readObservation(data, leaseId);
      const sent = received && recent.get(received.frameId);
      if (
        sent &&
        received &&
        received.tag === sent.tag &&
        received.layout === lastLayout &&
        received.layout === sent.layout &&
        received.captureUs === sent.captureUs &&
        received.width === sent.width &&
        received.height === sent.height
      ) {
        if (topic === ACTION_OBSERVATION_TOPIC) {
          if (!fixtureObservations.has(received.frameId)) {
            fixtureObservations.set(received.frameId, received.layout);
            if (fixtureObservations.size > 12)
              fixtureObservations.delete(
                fixtureObservations.keys().next().value!,
              );
            emit({ kind: 'fixtureObservation', frameId: received.frameId });
          }
          return;
        }
        const first = !observed;
        observed = true;
        if (received.layout > acknowledgedLayout) {
          acknowledgedLayout = received.layout;
          emit({
            kind: 'observed',
            width: sent.width,
            height: sent.height,
            layout: received.layout,
          });
        }
        if (first) {
          if (microphoneReady) emit({ kind: 'microphoneReady' });
          if (fixtureReady) emit({ kind: 'fixtureActionReady' });
          selectPlayback();
        }
        if (actionFixture)
          emit({ kind: 'fixtureFirstHop', frameId: received.frameId });
      }
      return;
    }
    if (
      !modelDestination ||
      !observed ||
      (topic !== MODEL_TEXT_TOPIC &&
        topic !== MODEL_RESPONSE_TOPIC &&
        topic !== MODEL_CANCELLED_TOPIC)
    )
      return;
    const packet = JSON.parse(Buffer.from(data).toString('utf8')) as {
      leaseId?: unknown;
      text?: unknown;
      layout?: unknown;
      responseId?: unknown;
    } | null;
    if (!leaseId || !packet || packet.leaseId !== leaseId) return;
    const id = packet.responseId;
    if (topic === MODEL_RESPONSE_TOPIC) {
      if (cancelling) return;
      if (
        id !== null &&
        (typeof id !== 'string' || !responseIdPattern.test(id))
      )
        return finish();
      target = id;
      emit({ kind: 'responseTarget', responseId: id });
      return;
    }
    if (topic === MODEL_CANCELLED_TOPIC) {
      if (!cancelling || id !== cancelling) return finish();
      cancelling = undefined;
      emit({ kind: 'responseCancelled', responseId: id });
      return;
    }
    const { text, layout } = packet;
    if (
      !lineInk &&
      !cancelling &&
      layout === lastLayout &&
      layout === acknowledgedLayout &&
      typeof text === 'string' &&
      text.length > 0 &&
      text.length <= 600 &&
      !/[\p{Cc}\p{Cf}]/u.test(text)
    ) {
      emit({ kind: 'text', text, layout });
    }
  }

  room.on(RoomEvent.Reconnecting, finish);
  room.on(RoomEvent.Disconnected, finish);
  room.on(RoomEvent.ParticipantDisconnected, (participant) => {
    if (participant.sid === workerSid) finish();
  });
  room.on(RoomEvent.TrackPublished, (_publication, participant) => {
    if (participant.identity === 'worker' && participant.sid === workerSid)
      selectPlayback();
  });
  room.on(RoomEvent.TrackUnpublished, (publication) => {
    if (publication === playbackTrack) retirePlayback(true);
  });
  room.on(RoomEvent.TrackUnsubscribed, (_track, publication) => {
    if (publication === playbackTrack) retirePlayback(true);
  });
  room.on(RoomEvent.TrackSubscriptionFailed, (sid) => {
    if (sid === playbackSid) retirePlayback(true);
  });
  room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (
      signal.aborted ||
      !observed ||
      playbackMuted ||
      playbackReader ||
      !playbackTrack ||
      publication !== playbackTrack ||
      participant.identity !== 'worker' ||
      participant.sid !== workerSid
    ) {
      publication.setSubscribed(false);
      return;
    }
    const reader = new AudioStream(track, {
      sampleRate: 48_000,
      numChannels: 1,
      frameSizeMs: 20,
    }).getReader();
    playbackReader = () => {
      void reader.cancel().catch(() => {});
    };
    emit({ kind: 'playbackReady' });
    void (async () => {
      while (!signal.aborted && !playbackMuted) {
        const { value } = await reader.read();
        if (!value || signal.aborted || playbackMuted) break;
        if (
          value.sampleRate !== 48_000 ||
          value.channels !== 1 ||
          value.samplesPerChannel !== 960 ||
          value.data.length !== 960
        )
          continue;
        const pcm = Buffer.allocUnsafe(1920);
        for (let index = 0; index < value.data.length; index++)
          pcm.writeInt16LE(value.data[index]!, index * 2);
        emit({
          kind: 'playback',
          seq: ++playbackSeq,
          sentAt: Date.now(),
          pcm: pcm.toString('base64'),
        });
      }
    })()
      .catch(finish)
      .finally(() => retirePlayback(true));
  });
  room.on(RoomEvent.DataReceived, (data, sender, kind, topic) => {
    if (
      !grant ||
      signal.aborted ||
      sender?.identity !== 'worker' ||
      sender.sid !== workerSid
    )
      return;
    try {
      if (
        (topic === ACTION_FEEDBACK_ACK_TOPIC ||
          topic === ACTION_FEEDBACK_READY_TOPIC ||
          topic === ACTION_OBSERVATION_TOPIC) &&
        kind !== DataPacketKind.KIND_RELIABLE
      ) {
        if (actionFixture) finish();
        return;
      }
      receivePreview(data, topic);
    } catch {
      finish();
    }
  });

  const done = (async () => {
    const deadline = setTimeout(finish, 20_000);
    try {
      signal.throwIfAborted();
      const ticket = (await readReply(
        await call(gateway, credential, '/v1/leases', 'POST'),
      )) as {
        leaseId?: unknown;
        url?: unknown;
        token?: unknown;
        modelDestination?: unknown;
      } | null;
      if (
        !ticket ||
        typeof ticket.leaseId !== 'string' ||
        !leasePattern.test(ticket.leaseId)
      )
        throw new Error('Invalid device lease');
      leaseId = ticket.leaseId;
      const path = '/v1/leases/' + ticket.leaseId;
      leasePath = path;
      if (
        ticket.url !== liveKitUrl ||
        ticket.modelDestination !== modelDestination ||
        typeof ticket.token !== 'string' ||
        !ticket.token ||
        ticket.token.length > 4096
      )
        throw new Error('Unexpected room destination');

      signal.throwIfAborted();
      await room.connect(liveKitUrl, ticket.token, {
        autoSubscribe: false,
        dynacast: false,
      });
      const participant = room.localParticipant;
      if (
        !participant ||
        participant.identity !== 'device' ||
        room.name !== roomName(ticket.leaseId)
      )
        throw new Error('Unexpected room identity');
      let worker = room.remoteParticipants.get('worker');
      while (!worker) {
        await delay(100, undefined, { signal });
        worker = room.remoteParticipants.get('worker');
      }
      workerSid = worker.sid;
      const challenge = randomBytes(16).toString('hex');
      signal.throwIfAborted();
      let echo: string;
      for (;;) {
        try {
          echo = await participant.performRpc({
            destinationIdentity: 'worker',
            method: READY_METHOD,
            payload: challenge,
            responseTimeout: 4000,
          });
          break;
        } catch (error) {
          // A joined peer can become visible just before registering its handler.
          if (
            !(error instanceof RpcError) ||
            error.code !== RpcError.ErrorCode.UNSUPPORTED_METHOD
          )
            throw error;
          await delay(100, undefined, { signal });
        }
      }
      if (
        echo !== challenge ||
        room.remoteParticipants.get('worker')?.sid !== workerSid
      )
        throw new Error('Room readiness failed');

      signal.throwIfAborted();
      const response = await fetch(gateway + path + '/start/' + challenge, {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        headers: {
          Authorization: `Bearer ${credential}`,
          ...(modelDestination && {
            'X-Skydive-Model-Destination': modelDestination,
          }),
          ...(microphone && { 'X-Skydive-Microphone': '1' }),
          ...(playback && { 'X-Skydive-Playback': '1' }),
          ...(lineInk && { 'X-Skydive-Line-Ink': '1' }),
        },
      });
      if (response.status !== 204) throw new Error('Room sharing refused');
      signal.throwIfAborted();
      clearTimeout(deadline);
      grant = true;
      emit({ kind: 'ready' });
      while (!signal.aborted) {
        await delay(5000, undefined, { signal });
        const renewed = await call(
          gateway,
          credential,
          path + '/renew',
          'POST',
          signal,
        );
        signal.throwIfAborted();
        if (renewed.status !== 204) throw new Error('Room lease ended');
      }
    } finally {
      clearTimeout(deadline);
      finish();
      retirePlayback();
      recent.clear();
      audio?.source.clearQueue();
      const deleted = revoke();
      await room.disconnect();
      await audio?.track.close();
      await track?.close(false);
      await source?.close();
      await deleted;
    }
  })();

  async function push(
    frame: VideoFrame,
    receivedAt: number,
    layout: number,
    captureUs: number,
  ) {
    signal.throwIfAborted();
    const participant = room.localParticipant;
    if (!grant || !participant || !leaseId)
      throw new Error('No screen publication grant');
    if (captureUs <= lastCaptureUs || layout < lastLayout || layout < 1)
      throw new Error('Invalid local observation order');
    lastCaptureUs = captureUs;
    lastLayout = layout;
    const now = performance.now();
    if (now - receivedAt > 350 || now - lastFrame < 110) return;
    const { carrier, reference } = tagFrame(frame, {
      leaseId,
      frameId: ++nextFrameId,
      layout,
      captureUs,
    });
    if (!source) {
      source = new VideoSource(carrier.width, carrier.height);
      track = LocalVideoTrack.createVideoTrack('skydive-screen', source);
      const options = new TrackPublishOptions();
      options.source = TrackSource.SOURCE_SCREENSHARE;
      options.videoCodec = VideoCodec.H264;
      options.simulcast = false;
      await participant.publishTrack(track, options);
    }
    signal.throwIfAborted();
    if (carrier.width !== source.width || carrier.height !== source.height)
      throw new Error('Screen dimensions changed');
    if (performance.now() - receivedAt > 350) return;
    recent.set(reference.frameId, reference);
    if (recent.size > 32) recent.delete(recent.keys().next().value!);
    await participant.publishData(Buffer.from(JSON.stringify(reference)), {
      reliable: true,
      topic: OBSERVATION_TOPIC,
      destination_identities: ['worker'],
    });
    if (!signal.aborted && performance.now() - receivedAt <= 350) {
      source.captureFrame(carrier);
      lastFrame = performance.now();
    }
  }

  async function startMicrophone(epoch: number) {
    signal.throwIfAborted();
    const local = room.localParticipant;
    if (
      !microphoneReady ||
      !observed ||
      !local ||
      audio ||
      cancelling ||
      epoch <= microphoneEpoch
    )
      throw new Error('Microphone is unavailable');
    const source = new AudioSource(48_000, 1, 40);
    const track = LocalAudioTrack.createAudioTrack(
      'skydive-microphone',
      source,
    );
    const current = {
      epoch,
      track,
      source,
      active: false,
      lastCaptureUs: 0,
      sid: undefined as string | undefined,
    };
    audio = current;
    microphoneEpoch = epoch;
    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;
    options.red = false;
    options.dtx = false;
    const publication = await local.publishTrack(track, options);
    signal.throwIfAborted();
    if (!publication.sid) throw new Error('Missing microphone track');
    current.sid = publication.sid;
    await local.publishData(Buffer.from(publication.sid), {
      reliable: true,
      topic: MICROPHONE_ON_TOPIC,
      destination_identities: ['worker'],
    });
  }

  async function stopMicrophone(epoch: number) {
    signal.throwIfAborted();
    const current = audio;
    const local = room.localParticipant;
    if (!current?.sid || !local || current.epoch !== epoch)
      throw new Error('Unexpected microphone generation');
    audio = undefined;
    current.source.clearQueue();
    try {
      await local.publishData(Buffer.from(current.sid), {
        reliable: true,
        topic: MICROPHONE_OFF_TOPIC,
        destination_identities: ['worker'],
      });
      await local.unpublishTrack(current.sid);
    } finally {
      await current.track.close();
    }
    if (!signal.aborted) emit({ kind: 'microphoneStopped', epoch });
  }

  async function pushMicrophone(
    pcm: Buffer,
    epoch: number,
    captureUs: number,
    receivedAt: number,
  ) {
    signal.throwIfAborted();
    const current = audio;
    if (
      !current?.active ||
      current.epoch !== epoch ||
      captureUs <= current.lastCaptureUs
    )
      return;
    current.lastCaptureUs = captureUs;
    if (
      performance.now() - receivedAt > 80 ||
      current.source.queuedDuration >= 40
    )
      return;
    const samples = new Int16Array(960);
    for (let index = 0; index < samples.length; index++)
      samples[index] = pcm.readInt16LE(index * 2);
    await current.source.captureFrame(new AudioFrame(samples, 48_000, 1, 960));
  }

  async function cancelResponse(id: string) {
    signal.throwIfAborted();
    const local = room.localParticipant;
    if (
      !modelDestination ||
      !leaseId ||
      !observed ||
      !local ||
      audio ||
      cancelling ||
      target !== id
    )
      throw new Error('Stale response cancellation');
    cancelling = id;
    target = null;
    retirePlayback();
    await local.publishData(
      Buffer.from(JSON.stringify({ leaseId, responseId: id })),
      {
        reliable: true,
        topic: MODEL_CANCEL_TOPIC,
        destination_identities: ['worker'],
      },
    );
  }

  async function sendPlaybackOff() {
    const participant = room.localParticipant;
    if (!playback || !grant || !leaseId || !participant)
      throw new Error('No playback grant');
    await participant.publishData(Buffer.from(leaseId), {
      reliable: true,
      topic: PLAYBACK_OFF_TOPIC,
      destination_identities: ['worker'],
    });
  }

  async function mutePlayback() {
    signal.throwIfAborted();
    if (!playback) throw new Error('No playback grant');
    if (playbackMuted) return;
    retirePlayback();
    await sendPlaybackOff();
  }

  async function sendActionFeedback(event: ActionFeedback) {
    signal.throwIfAborted();
    const participant = room.localParticipant;
    if (
      !actionFixture ||
      !fixtureReady ||
      !observed ||
      !leaseId ||
      !participant
    )
      throw new Error('No negotiated room action fixture');
    const message = parseActionFeedback(event);
    if (
      message.type === 'input.resume' &&
      fixtureObservations.get(message.frameId) !== lastLayout
    )
      throw new Error('Resume requires the current layout observation');
    await participant.publishData(
      Buffer.from(JSON.stringify({ leaseId, event: message })),
      {
        reliable: true,
        topic: ACTION_FEEDBACK_TOPIC,
        destination_identities: ['worker'],
      },
    );
  }

  return {
    done,
    push,
    startMicrophone,
    stopMicrophone,
    pushMicrophone,
    cancelResponse,
    mutePlayback,
    sendActionFeedback,
    signal,
  };
}
