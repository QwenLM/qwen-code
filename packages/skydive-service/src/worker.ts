import { setTimeout as delay } from 'node:timers/promises';
import {
  AudioStream,
  AudioSource,
  DataPacketKind,
  LocalAudioTrack,
  Room,
  RoomEvent,
  RpcError,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
  VideoRotation,
  VideoStream,
} from '@livekit/rtc-node';
import type {
  AudioFrame,
  RemoteTrackPublication,
  VideoFrame,
} from '@livekit/rtc-node';
import { openModelPeer } from './model-peer.js';
import type { ModelPeerConfig } from './model-peer.js';
import {
  ACTION_FEEDBACK_ACK_TOPIC,
  ACTION_FEEDBACK_READY_TOPIC,
  ACTION_FEEDBACK_TOPIC,
  ACTION_OBSERVATION_TOPIC,
  createActionFeedbackBatch,
  loopbackActionFixture,
  parseActionFeedback,
  readActionPacket,
} from './action-feedback.js';
import type {
  ActionFeedbackAck,
  FixtureActionBatch,
} from './action-feedback.js';
import { fixtureFrameProof } from './fixture-frame-proof.js';
import {
  call,
  FRAME_TOPIC,
  leasePattern,
  MAX_LINE_PACKET,
  MICROPHONE_ACTIVE_TOPIC,
  MICROPHONE_OFF_TOPIC,
  MICROPHONE_ON_TOPIC,
  MICROPHONE_READY_TOPIC,
  MODEL_CANCEL_TOPIC,
  MODEL_CANCELLED_TOPIC,
  MODEL_LINE_TOPIC,
  MODEL_RESPONSE_TOPIC,
  MODEL_TEXT_TOPIC,
  MODEL_VOICE_TRACK,
  OBSERVATION_TOPIC,
  PLAYBACK_OFF_TOPIC,
  readReply,
  READY_METHOD,
  responseIdPattern,
  roomName,
} from './protocol.js';
import type { RoomTicket } from './protocol.js';
import {
  joinObservations,
  MAX_HEIGHT,
  MAX_WIDTH,
  MARKER_HEIGHT,
  readObservation,
  tagFrame,
} from './room-observation.js';
import type { RoomObservation } from './room-observation.js';

export async function runRoomWorker(
  gateway: string,
  credential: string,
  ticket: RoomTicket,
  stop: AbortSignal,
  {
    inspectFrame,
    model,
    actionFixture,
  }: {
    inspectFrame?: (frame: VideoFrame, observation: RoomObservation) => void;
    model?: ModelPeerConfig;
    actionFixture?: FixtureActionBatch;
  } = {},
): Promise<void> {
  if (ticket.modelDestination !== model?.destination)
    throw new Error('Unexpected model destination');
  if (
    actionFixture &&
    !loopbackActionFixture(gateway, ticket.url, model?.destination)
  )
    throw new Error('Action feedback requires a loopback fixture');
  const feedback = actionFixture && createActionFeedbackBatch(actionFixture);
  const proof = feedback && fixtureFrameProof();
  const room = new Room();
  const session = new AbortController();
  const active = AbortSignal.any([stop, session.signal]);
  const path = `/v1/leases/${ticket.leaseId}`;
  const finish = () => session.abort();
  let revocation: Promise<unknown> | undefined;
  const revoke = () =>
    (revocation ??= call(gateway, credential, path, 'DELETE').catch(() => {}));
  active.addEventListener(
    'abort',
    () => {
      void revoke();
    },
    { once: true },
  );
  let selected: RemoteTrackPublication | undefined;
  let streaming = false;
  let firstFrame: Promise<void> | undefined;
  let deviceSid: string | undefined;
  let preparing = false;
  let frameDeadline: ReturnType<typeof setTimeout> | undefined;
  let modelPeer: ReturnType<typeof openModelPeer> | undefined;
  let sendingText = false;
  let leaseMicrophone = false;
  let leasePlayback = false;
  let leaseLineInk = false;
  let microphoneReady = false;
  let selectedMicrophone: RemoteTrackPublication | undefined;
  let requestedMicrophone: string | undefined;
  const retiredMicrophones = new Set<string>();
  let stopAudio: (() => void) | undefined;
  let cancelling = false;
  let acknowledgedLayout = 0;
  let resumeProof: { marker: string; layout: number } | undefined;
  const lineLane: Array<{ topic: string; packet: Buffer }> = [];
  let writingLineLane = false;
  let playbackMuted = false;
  let playback:
    | {
        source: AudioSource;
        track: LocalAudioTrack;
        sid?: string;
        writing: boolean;
      }
    | undefined;
  let publishingPlayback: Promise<void> | undefined;
  let closingPlayback: Promise<void> | undefined;

  function retirePlayback() {
    playbackMuted = true;
    modelPeer?.mutePlayback();
    playback?.source.clearQueue();
    closingPlayback ??= (async () => {
      await publishingPlayback;
      const current = playback;
      playback = undefined;
      try {
        if (current?.sid && !active.aborted) {
          await room.localParticipant?.unpublishTrack(current.sid);
        }
      } finally {
        await current?.track.close();
      }
    })().catch(finish);
  }

  function publishPlayback() {
    const participant = room.localParticipant;
    if (!leasePlayback || playbackMuted || !participant || active.aborted) {
      if (playbackMuted) modelPeer?.mutePlayback();
      return;
    }
    const source = new AudioSource(48_000, 1, 40);
    const track = LocalAudioTrack.createAudioTrack(MODEL_VOICE_TRACK, source);
    const current: NonNullable<typeof playback> = {
      source,
      track,
      writing: false,
    };
    playback = current;
    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;
    options.red = false;
    options.dtx = false;
    publishingPlayback = participant
      .publishTrack(track, options)
      .then((publication) => {
        if (!publication.sid) return finish();
        current.sid = publication.sid;
      })
      .catch(finish);
  }

  function forwardPlayback(frame: AudioFrame) {
    const current = playback;
    if (
      active.aborted ||
      playbackMuted ||
      !current?.sid ||
      current.writing ||
      current.source.queuedDuration >= 40
    )
      return;
    current.writing = true;
    void current.source
      .captureFrame(frame)
      .catch(finish)
      .finally(() => {
        current.writing = false;
      });
  }

  function retireMicrophone() {
    const sid = requestedMicrophone;
    if (!sid) return;
    retiredMicrophones.add(sid);
    if (retiredMicrophones.size > 16)
      retiredMicrophones.delete(retiredMicrophones.values().next().value!);
    requestedMicrophone = undefined;
    const publication = selectedMicrophone;
    selectedMicrophone = undefined;
    modelPeer?.setMicrophone(false);
    stopAudio?.();
    stopAudio = undefined;
    if (!active.aborted && publication?.subscribed)
      publication.setSubscribed(false);
  }

  function frameTimeout() {
    clearTimeout(frameDeadline);
    frameDeadline = setTimeout(finish, 5000);
  }

  function sendPreview(text: string, layout: number) {
    if (
      sendingText ||
      active.aborted ||
      cancelling ||
      layout !== acknowledgedLayout ||
      layout !== observations.layout
    )
      return;
    sendingText = true;
    void room.localParticipant
      ?.publishData(
        Buffer.from(JSON.stringify({ leaseId: ticket.leaseId, text, layout })),
        {
          reliable: true,
          topic: MODEL_TEXT_TOPIC,
          destination_identities: ['device'],
        },
      )
      .catch(finish)
      .finally(() => {
        sendingText = false;
      });
  }

  function sendResponse(topic: string, responseId: string | null) {
    if (active.aborted) return;
    if (leaseLineInk) {
      sendLineControl(topic, { responseId });
      return;
    }
    void room.localParticipant
      ?.publishData(
        Buffer.from(JSON.stringify({ leaseId: ticket.leaseId, responseId })),
        {
          reliable: true,
          topic,
          destination_identities: ['device'],
        },
      )
      .catch(finish);
  }

  function sendActionAck(event: ActionFeedbackAck) {
    if (active.aborted) return;
    void room.localParticipant
      ?.publishData(
        Buffer.from(JSON.stringify({ leaseId: ticket.leaseId, event })),
        {
          reliable: true,
          topic: ACTION_FEEDBACK_ACK_TOPIC,
          destination_identities: ['device'],
        },
      )
      .catch(finish);
  }

  function sendLineControl(
    topic: string,
    value:
      | { responseId: string | null }
      | { layout: number; event: Record<string, unknown> }
      | RoomObservation,
  ) {
    const participant = room.localParticipant;
    if (active.aborted || !participant) return;
    const packet = Buffer.from(
      JSON.stringify({ leaseId: ticket.leaseId, ...value }),
    );
    if (packet.length > MAX_LINE_PACKET || lineLane.length >= 32)
      return finish();
    lineLane.push({ topic, packet });
    if (writingLineLane) return;
    writingLineLane = true;
    void (async () => {
      try {
        while (!active.aborted) {
          const next = lineLane.shift();
          if (!next) return;
          await participant.publishData(next.packet, {
            reliable: true,
            topic: next.topic,
            destination_identities: ['device'],
          });
        }
      } catch {
        finish();
      } finally {
        writingLineLane = false;
      }
    })();
  }

  function sendFrameReceipt(reference: RoomObservation, topic = FRAME_TOPIC) {
    if (active.aborted) return;
    if (leaseLineInk) {
      sendLineControl(FRAME_TOPIC, reference);
    } else {
      void room.localParticipant
        ?.publishData(Buffer.from(JSON.stringify(reference)), {
          reliable: true,
          topic,
          destination_identities: ['device'],
        })
        .catch(finish);
    }
  }

  let firstMatched = false;
  const observations = joinObservations((frame, reference) => {
    if (active.aborted || !streaming || !selected) return;
    if (reference.layout > acknowledgedLayout) inspectFrame?.(frame, reference);
    if (!firstMatched) {
      firstMatched = true;
      if (model) {
        modelPeer = openModelPeer(
          {
            ...model,
            microphone: leaseMicrophone,
            playback: leasePlayback,
            lineInk: leaseLineInk,
            actionFixture: !!feedback,
          },
          active,
          sendPreview,
          finish,
          () => {
            publishPlayback();
            if (!leaseMicrophone || active.aborted) return;
            microphoneReady = true;
            void room.localParticipant
              ?.publishData(Buffer.from(ticket.leaseId), {
                reliable: true,
                topic: MICROPHONE_READY_TOPIC,
                destination_identities: ['device'],
              })
              .catch(finish);
          },
          {
            playback: forwardPlayback,
            target: (id) => sendResponse(MODEL_RESPONSE_TOPIC, id),
            cancelled: (id) => {
              cancelling = false;
              sendResponse(MODEL_CANCELLED_TOPIC, id);
            },
            actionAck: (ack, marker) => {
              if (!feedback) return;
              if (
                ack.type === 'action.resume.ack' &&
                (!resumeProof ||
                  marker !== resumeProof.marker ||
                  resumeProof.layout !== observations.layout)
              )
                throw new Error('Model resumed from a different observation');
              sendActionAck(feedback.acknowledge(ack));
            },
            actionFrame: (marker) => {
              if (active.aborted) return;
              const decoded = proof?.decoded(marker, observations.layout);
              if (decoded) sendFrameReceipt(decoded, ACTION_OBSERVATION_TOPIC);
            },
            actionReady: () => {
              if (!feedback || active.aborted) return;
              void room.localParticipant
                ?.publishData(Buffer.from(ticket.leaseId), {
                  reliable: true,
                  topic: ACTION_FEEDBACK_READY_TOPIC,
                  destination_identities: ['device'],
                })
                .catch(finish);
            },
            line: (layout, event) => {
              if (
                leaseLineInk &&
                layout === acknowledgedLayout &&
                !cancelling
              ) {
                sendLineControl(MODEL_LINE_TOPIC, { layout, event });
              }
            },
          },
        );
      }
    }
    if (reference.layout > acknowledgedLayout || proof) {
      acknowledgedLayout = reference.layout;
      sendFrameReceipt(reference);
    }
    frameTimeout();
    if (proof && modelPeer) {
      // ScreenTrack scales larger images. The fixture preserves marker cells at 720p.
      if (reference.width > 1280 || reference.height + MARKER_HEIGHT > 720)
        return finish();
      const tagged = tagFrame(frame, reference);
      if (modelPeer.push(tagged.carrier, reference.layout))
        proof.sent(tagged.reference.tag, reference);
    } else {
      modelPeer?.push(frame, reference.layout);
    }
  });

  room.on(RoomEvent.Reconnecting, finish);
  room.on(RoomEvent.Disconnected, finish);
  room.on(RoomEvent.ParticipantDisconnected, (participant) => {
    if (participant.identity === 'device') finish();
  });
  room.on(RoomEvent.TrackUnpublished, (publication) => {
    if (publication === selected) finish();
    if (publication.sid && publication.sid === requestedMicrophone)
      retireMicrophone();
  });
  room.on(RoomEvent.TrackMuted, (publication) => {
    if (publication === selectedMicrophone) retireMicrophone();
  });
  room.on(RoomEvent.TrackUnsubscribed, (_track, publication) => {
    if (publication === selectedMicrophone) retireMicrophone();
  });
  room.on(RoomEvent.TrackSubscriptionFailed, (sid) => {
    if (sid === selected?.sid || sid === selectedMicrophone?.sid) finish();
  });
  room.on(RoomEvent.DataReceived, (data, sender, kind, topic) => {
    if (
      active.aborted ||
      sender?.identity !== 'device' ||
      sender.sid !== deviceSid
    )
      return;
    if (topic === ACTION_FEEDBACK_TOPIC) {
      if (!feedback) return;
      try {
        if (
          kind !== DataPacketKind.KIND_RELIABLE ||
          !streaming ||
          !firstMatched ||
          !modelPeer
        )
          return finish();
        const event = parseActionFeedback(
          readActionPacket(data, ticket.leaseId),
        );
        const observation =
          event.type === 'input.resume'
            ? proof?.read(event.frameId, observations.layout)
            : undefined;
        const { forward, ack } = feedback.receive(
          event,
          event.type === 'input.nack'
            ? observations.latestFrameId
            : (observation?.reference.frameId ?? 0),
        );
        if (forward) {
          const marker =
            forward.type === 'input.resume' ? observation?.marker : undefined;
          if (marker && observation) {
            resumeProof = { marker, layout: observation.reference.layout };
          }
          if (!modelPeer.sendActionFeedback(forward, marker)) return finish();
        }
        if (ack) sendActionAck(ack);
      } catch {
        finish();
      }
      return;
    }
    if (topic === PLAYBACK_OFF_TOPIC) {
      if (!leasePlayback || Buffer.from(data).toString() !== ticket.leaseId)
        return finish();
      retirePlayback();
      return;
    }
    if (topic === MODEL_CANCEL_TOPIC) {
      try {
        if (!streaming || !modelPeer || cancelling || data.length > 256)
          return finish();
        const request = JSON.parse(Buffer.from(data).toString('utf8')) as {
          leaseId?: unknown;
          responseId?: unknown;
        };
        const id = request.responseId;
        if (
          request.leaseId !== ticket.leaseId ||
          typeof id !== 'string' ||
          !responseIdPattern.test(id)
        )
          return finish();
        retireMicrophone();
        if (leasePlayback) retirePlayback();
        cancelling = modelPeer.cancelResponse(id);
        if (!cancelling) finish();
      } catch {
        finish();
      }
      return;
    }
    if (
      microphoneReady &&
      (topic === MICROPHONE_ON_TOPIC || topic === MICROPHONE_OFF_TOPIC) &&
      data.length <= 128
    ) {
      const sid = Buffer.from(data).toString('utf8');
      if (!/^TR_[A-Za-z0-9]{1,100}$/.test(sid)) return;
      if (topic === MICROPHONE_OFF_TOPIC) {
        if (sid === requestedMicrophone) retireMicrophone();
      } else if (
        !cancelling &&
        !requestedMicrophone &&
        !retiredMicrophones.has(sid)
      )
        requestedMicrophone = sid;
      return;
    }
    if (topic !== OBSERVATION_TOPIC) return;
    const reference = readObservation(data, ticket.leaseId);
    if (!reference) return;
    try {
      observations.metadata(reference);
    } catch {
      finish();
    }
  });
  room.on(RoomEvent.TrackSubscribed, (track, publication, sender) => {
    if (publication.kind === TrackKind.KIND_AUDIO) {
      const model = modelPeer;
      const sid = publication.sid;
      if (
        active.aborted ||
        !microphoneReady ||
        !model ||
        !sid ||
        stopAudio ||
        sender.identity !== 'device' ||
        sender.sid !== deviceSid ||
        publication !== selectedMicrophone
      ) {
        publication.setSubscribed(false);
        return;
      }
      const reader = new AudioStream(track, {
        sampleRate: 48_000,
        numChannels: 1,
        frameSizeMs: 20,
      }).getReader();
      stopAudio = () => {
        void reader.cancel().catch(() => {});
      };
      model.setMicrophone(true);
      void room.localParticipant
        ?.publishData(Buffer.from(sid), {
          reliable: true,
          topic: MICROPHONE_ACTIVE_TOPIC,
          destination_identities: ['device'],
        })
        .catch(finish);
      void (async () => {
        while (!active.aborted && publication === selectedMicrophone) {
          const { value } = await reader.read();
          if (!value || active.aborted || publication !== selectedMicrophone)
            break;
          model.pushAudio(value);
        }
      })()
        .catch(finish)
        .finally(() => {
          if (publication === selectedMicrophone) retireMicrophone();
        });
      return;
    }
    if (
      active.aborted ||
      !streaming ||
      firstFrame ||
      publication !== selected ||
      sender.identity !== 'device' ||
      sender.sid !== deviceSid ||
      publication.mimeType?.toLowerCase() !== 'video/h264'
    ) {
      publication.setSubscribed(false);
      finish();
      return;
    }

    firstFrame = (async () => {
      const reader = new VideoStream(track).getReader();
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      active.addEventListener('abort', cancel, { once: true });
      try {
        while (!active.aborted) {
          const { value } = await reader.read();
          if (active.aborted || !value) {
            finish();
            return;
          }
          const { frame } = value;
          const { width, height } = frame;
          if (
            width < 2 ||
            height <= MARKER_HEIGHT ||
            width > MAX_WIDTH ||
            height > MAX_HEIGHT + MARKER_HEIGHT ||
            width % 2 ||
            height % 2 ||
            value.rotation !== VideoRotation.VIDEO_ROTATION_0
          ) {
            finish();
            return;
          }
          observations.video(frame);
        }
      } finally {
        active.removeEventListener('abort', cancel);
        const closed = reader.cancel();
        if (!active.aborted) publication.setSubscribed(false);
        await closed;
      }
    })().catch(finish);
  });

  const connectDeadline = setTimeout(finish, 15_000);
  try {
    if (active.aborted) return;
    // A stopped room isn't reused. Leave immediately after a late connect result.
    await room.connect(ticket.url, ticket.token, {
      autoSubscribe: false,
      dynacast: false,
      dataStream: { maxPayloadByteLength: 8192 },
    });
    clearTimeout(connectDeadline);
    if (
      active.aborted ||
      room.name !== roomName(ticket.leaseId) ||
      room.localParticipant?.identity !== 'worker'
    )
      return;
    room.localParticipant.registerRpcMethod(
      READY_METHOD,
      async ({ callerIdentity, payload }) => {
        if (
          active.aborted ||
          preparing ||
          callerIdentity !== 'device' ||
          !leasePattern.test(payload)
        ) {
          throw new RpcError(2001, 'Room readiness request rejected');
        }
        preparing = true;
        try {
          const response = await call(
            gateway,
            credential,
            path + '/ready/' + payload,
            'POST',
          );
          const { deviceSid: sid } = (await readReply(response)) as {
            deviceSid?: unknown;
          };
          if (typeof sid !== 'string' || !sid || active.aborted)
            throw new Error('Room lease unavailable');
          deviceSid = sid;
          return payload;
        } catch {
          finish();
          throw new RpcError(2002, 'Room lease unavailable');
        }
      },
    );

    while (!active.aborted) {
      const response = await call(
        gateway,
        credential,
        path + '/heartbeat',
        'POST',
      );
      if (response.status === 503 && !streaming) {
        await delay(200, undefined, { signal: active });
        continue;
      }
      if (!response.ok) break;
      const status = (await readReply(response)) as {
        phase?: unknown;
        microphone?: unknown;
        playback?: unknown;
        lineInk?: unknown;
      };
      if (status.phase === 'streaming') {
        const participant = room.remoteParticipants.get('device');
        if (!deviceSid || (participant && participant.sid !== deviceSid)) break;
        if (!streaming) {
          if (
            (status.microphone === true && !model?.microphone) ||
            (status.playback === true && !model?.playback) ||
            (status.lineInk === true && !model?.lineInk)
          )
            break;
          leaseMicrophone = status.microphone === true;
          leasePlayback = status.playback === true;
          leaseLineInk = status.lineInk === true;
          streaming = true;
          frameTimeout();
        } else if (
          leaseMicrophone !== (status.microphone === true) ||
          leasePlayback !== (status.playback === true) ||
          leaseLineInk !== (status.lineInk === true)
        )
          break;
        const publications = [
          ...(participant?.trackPublications.values() ?? []),
        ] as RemoteTrackPublication[];
        const video = publications.filter(
          (track) => track.source === TrackSource.SOURCE_SCREENSHARE,
        );
        const microphone = publications.filter(
          (track) => track.source === TrackSource.SOURCE_MICROPHONE,
        );
        if (
          video.length > 1 ||
          microphone.length > (leaseMicrophone ? 1 : 0) ||
          video.length + microphone.length !== publications.length
        )
          break;
        const publication = video[0];
        if (publication && !selected) {
          if (
            publication.kind !== TrackKind.KIND_VIDEO ||
            publication.source !== TrackSource.SOURCE_SCREENSHARE ||
            publication.mimeType?.toLowerCase() !== 'video/h264' ||
            !publication.width ||
            !publication.height ||
            publication.width > MAX_WIDTH ||
            publication.height > MAX_HEIGHT + MARKER_HEIGHT
          )
            break;
          selected = publication;
          publication.setSubscribed(true);
        } else if (selected && selected !== publication) break;
        const mic = microphone[0];
        if (
          mic &&
          (mic.kind !== TrackKind.KIND_AUDIO ||
            mic.mimeType?.toLowerCase() !== 'audio/opus')
        )
          break;
        if (selectedMicrophone && selectedMicrophone !== mic)
          retireMicrophone();
        if (
          microphoneReady &&
          mic?.sid &&
          mic.sid === requestedMicrophone &&
          !mic.muted &&
          !selectedMicrophone
        ) {
          selectedMicrophone = mic;
          mic.setSubscribed(true);
        }
      } else if (
        streaming ||
        (status.phase !== 'waiting' && status.phase !== 'ready')
      )
        break;
      await delay(250, undefined, { signal: active });
    }
  } finally {
    finish();
    retireMicrophone();
    retirePlayback();
    observations.close();
    clearTimeout(connectDeadline);
    clearTimeout(frameDeadline);
    await revoke();
    await firstFrame;
    await modelPeer?.close();
    await room.disconnect();
    await closingPlayback;
  }
}
