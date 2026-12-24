/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useDaemonAvailabilityController } from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import { resumeAudioContextAfterMic } from '../utils/audio-context-resume.js';
import {
  bearerSubprotocol,
  describeMicError,
  floatToPcm16,
  toVoiceWebSocketUrl,
  WS_AUTH_SUBPROTOCOL,
} from './capture-utils';

// Re-exported: existing callers and tests import it from this module.
export { toVoiceWebSocketUrl };

/**
 * Captures 16 kHz mono PCM in the browser and streams it to the immutable
 * workspace owner selected when recording starts. Credentials remain in the
 * browser-to-daemon transport; transcription stays server-side. The bearer
 * subprotocol is verified by the daemon's ACP upgrade listener in
 * `serve/acp-http/index.ts`.
 */
export type VoiceCaptureStatus =
  | 'idle'
  | 'connecting'
  | 'recording'
  | 'transcribing'
  | 'error';

export interface VoiceCaptureTarget {
  ownerKey: string;
  streamPath: string;
}

export interface VoiceUnexpectedClose {
  code: number;
  reason: string;
}

export interface UseVoiceCaptureOptions {
  baseUrl: string;
  token?: string;
  target: VoiceCaptureTarget | undefined;
  /** Session the dictation's usage is recorded against, when there is one. */
  sessionId?: string;
  /** Called with the final transcript (may be empty). */
  onFinal: (text: string) => void;
  onError?: (message: string) => void;
  onUnexpectedClose?: (event: VoiceUnexpectedClose) => void;
}

export interface UseVoiceCaptureReturn {
  status: VoiceCaptureStatus;
  interimText: string;
  /** Recent input level, 0..1, for a live meter. */
  audioLevel: number;
  errorMessage: string | undefined;
  start: () => void;
  stop: () => void;
  releaseHold: () => void;
  abort: () => void;
  /**
   * Stop an active capture and resolve with its final transcript once the
   * server finalizes ('' when idle, empty, failed, or aborted). While a flush
   * is pending the final transcript is delivered only through this promise —
   * `onFinal` is suppressed so the caller owns insertion (e.g. a send that
   * must include the dictation).
   */
  flush: () => Promise<string>;
}

const SAMPLE_RATE = 16_000;
const FRAME_SIZE = 2048;
const START_TIMEOUT_MS = 60_000;
const TRANSCRIPTION_TIMEOUT_MS = 60_000;
const MAX_BUFFERED_PCM_BYTES =
  SAMPLE_RATE * Int16Array.BYTES_PER_ELEMENT * (START_TIMEOUT_MS / 1000);

interface CaptureResources {
  ws?: WebSocket;
  stream?: MediaStream;
  context?: AudioContext;
  source?: MediaStreamAudioSourceNode;
  // ScriptProcessorNode (not AudioWorklet): the Web Shell CSP `script-src`
  // omits `blob:`, which blocks a Blob-URL worklet module. ScriptProcessor
  // needs no module load, so it sidesteps CSP entirely.
  processor?: ScriptProcessorNode;
  sink?: GainNode;
  transcribeTimeout?: ReturnType<typeof setTimeout>;
}

interface CaptureSnapshot {
  generation: number;
  ownerKey: string;
  streamPath: string;
  sessionId?: string;
  onFinal: (text: string) => void;
  onError?: (message: string) => void;
  onUnexpectedClose?: (event: VoiceUnexpectedClose) => void;
}

interface PendingFlush {
  promise: Promise<string>;
  resolve: (text: string) => void;
  timeout?: ReturnType<typeof setTimeout>;
}

export function useVoiceCapture({
  baseUrl,
  token,
  target,
  sessionId,
  onFinal,
  onError,
  onUnexpectedClose,
}: UseVoiceCaptureOptions): UseVoiceCaptureReturn {
  const [status, setStatus] = useState<VoiceCaptureStatus>('idle');
  const [interimText, setInterimText] = useState('');
  const [audioLevel, setAudioLevel] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string>();
  const availability = useDaemonAvailabilityController();

  const resourcesRef = useRef<CaptureResources>({});
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const stopWhenConnectedRef = useRef(false);
  const audioReadyRef = useRef(false);
  const statusRef = useRef<VoiceCaptureStatus>('idle');
  const snapshotRef = useRef<CaptureSnapshot | undefined>(undefined);
  const flushRef = useRef<PendingFlush | null>(null);

  const applyStatus = useCallback((next: VoiceCaptureStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const clearTranscribeTimeout = useCallback(() => {
    const resources = resourcesRef.current;
    if (!resources.transcribeTimeout) return;
    clearTimeout(resources.transcribeTimeout);
    resources.transcribeTimeout = undefined;
  }, []);

  const settleFlush = useCallback((text: string) => {
    const pending = flushRef.current;
    if (!pending) return;
    flushRef.current = null;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.resolve(text);
  }, []);

  const teardownAudio = useCallback(() => {
    const resources = resourcesRef.current;
    if (resources.processor) resources.processor.onaudioprocess = null;
    for (const node of [
      resources.processor,
      resources.source,
      resources.sink,
    ]) {
      try {
        node?.disconnect();
      } catch {
        // Best-effort browser resource cleanup.
      }
    }
    const { context, stream } = resources;
    resources.context = undefined;
    if (context) context.onstatechange = null;
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    if (context && context.state !== 'closed') {
      void context.close().catch(() => {});
    }
    resources.processor = undefined;
    resources.source = undefined;
    resources.sink = undefined;
    resources.stream = undefined;
  }, []);

  const cleanup = useCallback(() => {
    generationRef.current++;
    snapshotRef.current = undefined;
    stopWhenConnectedRef.current = false;
    audioReadyRef.current = false;
    teardownAudio();
    clearTranscribeTimeout();
    const resources = resourcesRef.current;
    if (resources.ws) {
      try {
        resources.ws.onopen = null;
        resources.ws.onmessage = null;
        resources.ws.onerror = null;
        resources.ws.onclose = null;
        resources.ws.close();
      } catch {
        // Best-effort browser resource cleanup.
      }
      resources.ws = undefined;
    }
  }, [clearTranscribeTimeout, teardownAudio]);

  const snapshotIsCurrent = useCallback(
    (snapshot: CaptureSnapshot): boolean =>
      mountedRef.current &&
      generationRef.current === snapshot.generation &&
      snapshotRef.current === snapshot,
    [],
  );

  const fail = useCallback(
    (error: unknown, snapshot: CaptureSnapshot) => {
      if (!snapshotIsCurrent(snapshot)) return;
      const message = isDaemonUnavailableError(error)
        ? 'Cannot reach the service.'
        : error instanceof Error
          ? error.message
          : String(error);
      cleanup();
      settleFlush('');
      if (!mountedRef.current) return;
      applyStatus('error');
      setInterimText('');
      setAudioLevel(0);
      setErrorMessage(message);
      snapshot.onError?.(message);
    },
    [applyStatus, cleanup, settleFlush, snapshotIsCurrent],
  );

  const finishWith = useCallback(
    (text: string, snapshot: CaptureSnapshot) => {
      if (!snapshotIsCurrent(snapshot)) return;
      const flushing = flushRef.current !== null;
      cleanup();
      settleFlush(text);
      if (!mountedRef.current) return;
      applyStatus('idle');
      setInterimText('');
      setAudioLevel(0);
      // A pending flush owns the transcript: its caller inserts the text
      // (e.g. into the composer right before a send), so onFinal must not
      // insert it a second time.
      if (!flushing) snapshot.onFinal(text);
    },
    [applyStatus, cleanup, settleFlush, snapshotIsCurrent],
  );

  const abort = useCallback(() => {
    const resources = resourcesRef.current;
    if (resources.ws?.readyState === WebSocket.OPEN) {
      try {
        resources.ws.send(JSON.stringify({ type: 'abort' }));
      } catch {
        // The socket may have closed between the readyState check and send.
      }
    }
    cleanup();
    settleFlush('');
    if (!mountedRef.current) return;
    applyStatus('idle');
    setInterimText('');
    setAudioLevel(0);
    setErrorMessage(undefined);
  }, [applyStatus, cleanup, settleFlush]);

  const finalize = useCallback(
    (ws: WebSocket, snapshot: CaptureSnapshot) => {
      teardownAudio();
      setAudioLevel(0);
      applyStatus('transcribing');
      try {
        ws.send(
          JSON.stringify({
            type: 'stop',
            ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
          }),
        );
        clearTranscribeTimeout();
        resourcesRef.current.transcribeTimeout = setTimeout(() => {
          if (
            snapshotIsCurrent(snapshot) &&
            statusRef.current === 'transcribing'
          ) {
            fail('Transcription timed out.', snapshot);
          }
        }, TRANSCRIPTION_TIMEOUT_MS);
      } catch {
        fail('Failed to finalize voice transcription.', snapshot);
      }
    },
    [
      applyStatus,
      clearTranscribeTimeout,
      fail,
      snapshotIsCurrent,
      teardownAudio,
    ],
  );

  const targetIdentity = target
    ? JSON.stringify([target.ownerKey, target.streamPath, sessionId])
    : undefined;
  const previousTargetIdentityRef = useRef(targetIdentity);
  useLayoutEffect(() => {
    if (previousTargetIdentityRef.current === targetIdentity) return;
    previousTargetIdentityRef.current = targetIdentity;
    if (snapshotRef.current) abort();
    else {
      applyStatus('idle');
      setInterimText('');
      setAudioLevel(0);
      setErrorMessage(undefined);
    }
  }, [abort, applyStatus, targetIdentity]);

  const start = useCallback(() => {
    if (
      !target ||
      (statusRef.current !== 'idle' && statusRef.current !== 'error')
    ) {
      return;
    }

    setErrorMessage(undefined);
    setInterimText('');
    stopWhenConnectedRef.current = false;
    audioReadyRef.current = false;
    applyStatus('connecting');
    const snapshot: CaptureSnapshot = {
      generation: ++generationRef.current,
      ownerKey: target.ownerKey,
      streamPath: target.streamPath,
      ...(sessionId ? { sessionId } : {}),
      onFinal,
      ...(onError ? { onError } : {}),
      ...(onUnexpectedClose ? { onUnexpectedClose } : {}),
    };
    snapshotRef.current = snapshot;
    try {
      availability?.assertAvailable();
    } catch (error) {
      fail(error, snapshot);
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      fail(
        window.isSecureContext
          ? 'Microphone capture is not supported in this browser.'
          : 'Microphone needs a secure context — open the Web Shell via localhost/127.0.0.1 or https.',
        snapshot,
      );
      return;
    }

    let context: AudioContext;
    let contextReady: Promise<void>;
    try {
      context = new AudioContext({ sampleRate: SAMPLE_RATE });
      resourcesRef.current.context = context;
      if (context.sampleRate !== SAMPLE_RATE) {
        throw new Error(
          `Browser audio rate ${context.sampleRate} Hz is not the required ${SAMPLE_RATE} Hz.`,
        );
      }
      contextReady =
        context.state === 'suspended' ? context.resume() : Promise.resolve();
    } catch (error) {
      fail(error, snapshot);
      return;
    }

    clearTranscribeTimeout();
    resourcesRef.current.transcribeTimeout = setTimeout(() => {
      if (snapshotIsCurrent(snapshot) && statusRef.current === 'connecting') {
        fail('Voice capture timed out while starting.', snapshot);
      }
    }, START_TIMEOUT_MS);

    let ws: WebSocket;
    try {
      ws = new WebSocket(
        toVoiceWebSocketUrl(baseUrl, snapshot.streamPath),
        token ? [WS_AUTH_SUBPROTOCOL, bearerSubprotocol(token)] : undefined,
      );
      ws.binaryType = 'arraybuffer';
      resourcesRef.current.ws = ws;
    } catch (error) {
      fail(error, snapshot);
      return;
    }

    const bufferedPcm: ArrayBuffer[] = [];
    let bufferedPcmBytes = 0;
    let wsOpen = false;
    let started = false;
    let serverResponded = false;

    // A normal stop keeps the socket snapshot alive for the final transcript,
    // but queued audio callbacks must expire as soon as we release the mic.
    const ownsAudio = () =>
      snapshotIsCurrent(snapshot) && resourcesRef.current.context === context;
    const interrupted = () => {
      if (ownsAudio()) {
        fail(
          'Recording interrupted. Check your microphone and retry.',
          snapshot,
        );
      }
    };
    let tracks: MediaStreamTrack[] = [];
    const trackEnded = () =>
      tracks.some((track) => track.readyState === 'ended');
    const checkAudio = () => {
      if (!ownsAudio()) return false;
      if (context.state === 'running' && !trackEnded()) return true;
      interrupted();
      return false;
    };
    context.onstatechange = () => {
      if (
        context.state === 'closed' ||
        (audioReadyRef.current && context.state !== 'running')
      ) {
        interrupted();
      }
    };

    const completeConnectionIfReady = () => {
      if (!wsOpen || !audioReadyRef.current || !snapshotIsCurrent(snapshot)) {
        return;
      }
      if (!stopWhenConnectedRef.current && !checkAudio()) return;
      clearTranscribeTimeout();
      if (!started) {
        try {
          ws.send(JSON.stringify({ type: 'start' }));
          started = true;
          if (bufferedPcm.length > 0) {
            for (const pcm of bufferedPcm) {
              if (!snapshotIsCurrent(snapshot)) return;
              ws.send(pcm);
            }
            bufferedPcm.length = 0;
            bufferedPcmBytes = 0;
          }
        } catch {
          fail('Failed to start voice transcription.', snapshot);
          return;
        }
      }
      if (stopWhenConnectedRef.current) {
        stopWhenConnectedRef.current = false;
        finalize(ws, snapshot);
        return;
      }
      if (!serverResponded) {
        resourcesRef.current.transcribeTimeout = setTimeout(() => {
          if (
            snapshotIsCurrent(snapshot) &&
            statusRef.current === 'recording'
          ) {
            fail(
              'No response from server. Check that the voice model is running.',
              snapshot,
            );
          }
        }, TRANSCRIPTION_TIMEOUT_MS);
      }
      applyStatus('recording');
    };

    ws.onopen = () => {
      if (!snapshotIsCurrent(snapshot)) {
        try {
          ws.close();
        } catch {
          // The stale socket may already be closed.
        }
        return;
      }
      wsOpen = true;
      completeConnectionIfReady();
    };

    ws.onmessage = (event: MessageEvent) => {
      if (!snapshotIsCurrent(snapshot)) return;
      if (statusRef.current === 'recording') {
        clearTranscribeTimeout();
      }
      let message: { type?: string; text?: string; message?: string };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      serverResponded = true;
      if (message.type === 'interim') {
        setInterimText(message.text ?? '');
      } else if (message.type === 'final') {
        finishWith(message.text ?? '', snapshot);
      } else if (message.type === 'error') {
        fail(
          message.message ?? message.text ?? 'Voice transcription failed.',
          snapshot,
        );
      }
    };

    ws.onerror = () => {
      // The close event carries the useful code and reason.
    };
    ws.onclose = (event) => {
      // A close before a final result is never successful completion.
      if (
        !snapshotIsCurrent(snapshot) ||
        !(
          statusRef.current === 'recording' ||
          statusRef.current === 'connecting' ||
          statusRef.current === 'transcribing'
        )
      ) {
        return;
      }
      if (event.code < 4000 && event.code !== 1013) void availability?.check();
      const code = event.code || 1006;
      const reason = event.reason || 'none';
      try {
        snapshot.onUnexpectedClose?.({ code, reason });
      } catch {
        // An observer must not prevent capture cleanup.
      }
      fail(
        code === 1013
          ? reason === 'none'
            ? 'Voice capacity is temporarily unavailable. Retry shortly.'
            : reason
          : `Voice connection closed (code=${code}, reason=${reason}).`,
        snapshot,
      );
    };

    void (async () => {
      try {
        const streamPromise = navigator.mediaDevices
          .getUserMedia({
            audio: {
              channelCount: 1,
              echoCancellation: true,
              noiseSuppression: true,
            },
          })
          .then(
            (stream) => {
              if (!ownsAudio()) {
                stream.getTracks().forEach((track) => track.stop());
              } else {
                resourcesRef.current.stream = stream;
                tracks = stream.getTracks();
                for (const track of tracks) track.onended = interrupted;
                if (trackEnded()) interrupted();
              }
              return stream;
            },
            (error: unknown) => {
              throw new Error(describeMicError(error));
            },
          );
        const [stream] = await Promise.all([streamPromise, contextReady]);
        if (!ownsAudio()) return;

        availability?.assertAvailable();
        // iOS Safari can interrupt or suspend the context while getUserMedia
        // switches AVAudioSession to PlayAndRecord.
        if (context.state !== 'running') {
          await resumeAudioContextAfterMic(context);
        }
        if (!checkAudio()) return;

        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(FRAME_SIZE, 1, 1);
        // ScriptProcessor fires only while connected to a destination. A muted
        // gain node keeps the microphone out of the speakers.
        const sink = context.createGain();
        sink.gain.value = 0;
        resourcesRef.current.source = source;
        resourcesRef.current.processor = processor;
        resourcesRef.current.sink = sink;

        processor.onaudioprocess = (event: AudioProcessingEvent) => {
          if (!checkAudio()) return;
          const { pcm, level } = floatToPcm16(
            event.inputBuffer.getChannelData(0),
          );
          setAudioLevel(level);
          if (started) {
            if (ws.readyState === WebSocket.OPEN) ws.send(pcm);
          } else {
            if (bufferedPcmBytes + pcm.byteLength > MAX_BUFFERED_PCM_BYTES) {
              fail(
                'Voice capture buffer limit reached while starting.',
                snapshot,
              );
              return;
            }
            bufferedPcm.push(pcm);
            bufferedPcmBytes += pcm.byteLength;
          }
        };
        if (!stopWhenConnectedRef.current) {
          source.connect(processor);
          processor.connect(sink);
          sink.connect(context.destination);
        }

        audioReadyRef.current = true;
        completeConnectionIfReady();
      } catch (error) {
        fail(error, snapshot);
      }
    })();
  }, [
    applyStatus,
    availability,
    baseUrl,
    clearTranscribeTimeout,
    fail,
    finalize,
    finishWith,
    onError,
    onFinal,
    onUnexpectedClose,
    sessionId,
    snapshotIsCurrent,
    target,
    token,
  ]);

  const stop = useCallback(() => {
    const snapshot = snapshotRef.current;
    if (!snapshot) {
      abort();
      return;
    }
    if (statusRef.current === 'transcribing') return;
    if (statusRef.current === 'connecting') {
      stopWhenConnectedRef.current = true;
      if (audioReadyRef.current) {
        if (resourcesRef.current.processor) teardownAudio();
        clearTranscribeTimeout();
      } else if (resourcesRef.current.stream) {
        teardownAudio();
      }
      return;
    }
    const ws = resourcesRef.current.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      abort();
      return;
    }
    finalize(ws, snapshot);
  }, [abort, clearTranscribeTimeout, finalize, teardownAudio]);

  const releaseHold = useCallback(() => {
    if (!snapshotRef.current) return;
    // Before audio setup completes there is nothing to flush. Waiting for a
    // suspended context to resume could leave the microphone live after release.
    if (!audioReadyRef.current) abort();
    else stop();
  }, [abort, stop]);

  const flush = useCallback((): Promise<string> => {
    if (flushRef.current) return flushRef.current.promise;
    if (!snapshotRef.current) return Promise.resolve('');
    let resolve!: (text: string) => void;
    const promise = new Promise<string>((resolver) => {
      resolve = resolver;
    });
    const pending: PendingFlush = { promise, resolve };
    flushRef.current = pending;
    // A deferred stop while connecting clears the start timeout once audio is
    // ready, so a flush needs its own bound. Route the expiry through fail()
    // like the regular transcribe timeout: the send proceeds without the
    // dictation, but the user sees why instead of a silent abort that also
    // clears the error.
    pending.timeout = setTimeout(() => {
      const snapshot = snapshotRef.current;
      if (snapshot) fail('Transcription timed out.', snapshot);
      else settleFlush('');
    }, TRANSCRIPTION_TIMEOUT_MS);
    stop();
    return promise;
  }, [fail, settleFlush, stop]);

  useEffect(() => {
    const unsubscribe = availability?.subscribe(() => {
      const snapshot = snapshotRef.current;
      if (snapshot && availability.getSnapshot() !== 'available') {
        fail('Cannot reach the service.', snapshot);
      }
    });
    return () => {
      unsubscribe?.();
      if (snapshotRef.current) abort();
    };
  }, [availability, abort, fail]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      settleFlush('');
      cleanup();
    };
  }, [cleanup, settleFlush]);

  return {
    status,
    interimText,
    audioLevel,
    errorMessage,
    start,
    stop,
    releaseHold,
    abort,
    flush,
  };
}
