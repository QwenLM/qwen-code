/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IncomingMessage } from 'node:http';
import type { RawData, WebSocket } from 'ws';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import {
  loadDaemonVoiceContext,
  type DaemonVoiceContext,
} from './resolve-voice-config.js';
import {
  resolveVoiceBaseUrlNetworkAllowed,
  resolveVoiceStreamConfig,
  transcribeVoiceAudio,
} from '@qwen-code/serve/support/services/voice-transcriber.js';
import { openVoiceStream } from '@qwen-code/serve/support/ui/voice/voice-stream-session.js';
import { openQwenAsrRealtimeStream } from '@qwen-code/serve/support/ui/voice/qwen-asr-realtime-session.js';
import { openVoiceStreamWithRetry } from '@qwen-code/serve/support/ui/voice/voice-stream-retry.js';
import {
  sanitizeDaemonLogLine,
  writeStderrLine,
  writeStderrLineSafe,
} from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { SessionModelUsage } from '@qwen-code/acp-bridge/status';
import type { ProviderUsage } from '@qwen-code/serve/support/services/provider-usage.js';
import type {
  VoiceStreamCallbacks,
  VoiceStreamSession,
} from '@qwen-code/serve/support/ui/voice/voice-stream-session.js';
import {
  MAX_CONCURRENT_VOICE_SESSIONS,
  type VoiceAdmissionLease,
  type VoiceAdmissionResult,
  VoiceLeaseAbortError,
} from './workspace-voice-coordinator.js';

const debugLogger = createDebugLogger('VOICE_WS');

// Qwen-ASR caps each audio file at 10 MB / ~5 minutes; guard the batch buffer
// before WAV-encoding so an overlong stream fails with a clear message.
const MAX_BATCH_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_QUEUED_AUDIO_BYTES = MAX_BATCH_AUDIO_BYTES * 2;
// Hard cap on a single voice connection so a client that opens the socket and
// never sends `stop` can't pin an upstream ASR session indefinitely.
const MAX_CONNECTION_MS = 6 * 60_000;
const GENERIC_TRANSCRIPTION_ERROR =
  'Voice transcription failed. Please try again.';
const NO_VOICE_MODEL_ERROR = 'No voice model is configured for this workspace.';

// Audio is 16 kHz mono signed-16-bit PCM. Browser capture sends raw frames; the
// batch transcription path (non-streaming models) wants a WAV container.
const SAMPLE_RATE = 16_000;

function buildWavHeader(dataLen: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // audio format = PCM
  header.writeUInt16LE(1, 22); // channels = mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate (mono, 16-bit)
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(dataLen, 40);
  return header;
}

function toBufferView(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function encodeWavChunks(
  chunks: readonly Uint8Array[],
  dataLen: number,
): Uint8Array {
  const parts: Buffer[] = new Array(chunks.length + 1);
  parts[0] = buildWavHeader(dataLen);
  for (let i = 0; i < chunks.length; i++) {
    parts[i + 1] = toBufferView(chunks[i]);
  }
  return Buffer.concat(parts, 44 + dataLen);
}

export function encodeWav(pcm: Uint8Array): Uint8Array {
  return encodeWavChunks([pcm], pcm.byteLength);
}

/** Injection seams for unit tests; production uses the reused CLI pipeline. */
export interface VoiceWsDeps {
  loadContext?: (workspaceCwd: string) => DaemonVoiceContext;
  env?: Readonly<Record<string, string | undefined>>;
  isWorkspaceTrusted?: () => boolean;
  openStream?: (
    ctx: DaemonVoiceContext,
    callbacks: VoiceStreamCallbacks,
    abortSignal?: AbortSignal,
  ) => Promise<VoiceStreamSession>;
  transcribe?: (
    ctx: DaemonVoiceContext,
    pcm: Uint8Array,
    abortSignal?: AbortSignal,
    onUsage?: (usage: ProviderUsage, model: string) => void,
  ) => Promise<string>;
  acquireVoiceLease?: () => VoiceAdmissionResult;
  /** Add a dictation's usage to the session named by the client's `stop`. */
  recordUsage?: (sessionId: string, usage: SessionModelUsage) => Promise<void>;
}

async function defaultOpenStream(
  ctx: DaemonVoiceContext,
  callbacks: VoiceStreamCallbacks,
  abortSignal?: AbortSignal,
): Promise<VoiceStreamSession> {
  try {
    const cfg = resolveVoiceStreamConfig({
      config: ctx.models,
      settings: ctx.settings,
      voiceModel: ctx.voiceModel,
      env: ctx.env,
    });
    const lookup = await resolveVoiceBaseUrlNetworkAllowed(
      cfg,
      undefined,
      abortSignal,
    );
    const streamDeps = { abortSignal, ...(lookup ? { lookup } : {}) };
    return await openVoiceStreamWithRetry(
      () =>
        cfg.transport === 'qwen-asr-realtime'
          ? openQwenAsrRealtimeStream(cfg, callbacks, streamDeps)
          : openVoiceStream(cfg, callbacks, streamDeps),
      { abortSignal },
    );
  } catch (error) {
    debugLogger.debug(`[voice-ws] stream open error: ${errMessage(error)}`);
    throw new Error(GENERIC_TRANSCRIPTION_ERROR);
  }
}

function transcribeWav(
  ctx: DaemonVoiceContext,
  wav: Uint8Array,
  abortSignal?: AbortSignal,
  onUsage?: (usage: ProviderUsage, model: string) => void,
): Promise<string> {
  return transcribeVoiceAudio(
    { data: wav, mimeType: 'audio/wav' },
    {
      config: ctx.models,
      settings: ctx.settings,
      voiceModel: ctx.voiceModel,
      env: ctx.env,
      abortSignal,
      ...(onUsage ? { onUsage } : {}),
    },
  ).catch((error: unknown) => {
    debugLogger.debug(
      `[voice-ws] batch transcription error: ${errMessage(error)}`,
    );
    if (error instanceof SubscriptionOAuthError) throw error;
    throw new Error(GENERIC_TRANSCRIPTION_ERROR);
  });
}

type VoiceWsOutcome = 'finalized' | 'aborted' | 'failed' | 'closed';

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function voiceLeaseCloseReason(signal: AbortSignal): string {
  if (!(signal.reason instanceof VoiceLeaseAbortError)) {
    return 'Workspace removed';
  }
  switch (signal.reason.kind) {
    case 'daemon_shutdown':
      return 'Server shutting down';
    case 'trust_reconfigured':
      return 'Workspace trust reconfigured';
    case 'workspace_removed':
      return 'Workspace removed';
    default:
      return signal.reason.message;
  }
}

function voiceConfigErrorMessage(error: unknown): string {
  if (error instanceof SubscriptionOAuthError)
    return subscriptionErrorMessage(error);
  const message = errMessage(error);
  return message === NO_VOICE_MODEL_ERROR
    ? message
    : GENERIC_TRANSCRIPTION_ERROR;
}

/** Normalize a `ws` frame (Buffer | ArrayBuffer | Buffer[]) to a Buffer. */
function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

interface ControlMessage {
  type: 'start' | 'stop' | 'abort';
  sessionId?: string;
}

const MAX_SESSION_ID_LENGTH = 256;

function parseControl(text: string): ControlMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const { type, sessionId } = (parsed ?? {}) as {
    type?: unknown;
    sessionId?: unknown;
  };
  if (type === 'start' || type === 'abort') return { type };
  if (type !== 'stop') return undefined;
  return typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= MAX_SESSION_ID_LENGTH
    ? { type, sessionId }
    : { type };
}

/**
 * Build the per-connection handler for the daemon `/voice/stream` WebSocket.
 *
 * Protocol — client → server:
 *   - text  `{"type":"start"}`  open the upstream session (optional; lazily
 *           opened on first audio frame otherwise)
 *   - binary  raw s16le/16 kHz/mono PCM frames
 *   - text  `{"type":"stop","sessionId"?:string}`  finalize and return the
 *           transcript; its usage is added to the named session, if any
 *   - text  `{"type":"abort"}`  discard and close
 *
 * server → client:
 *   - `{"type":"ready","streaming":bool,"model":string}`
 *   - `{"type":"interim","text":string}`  (streaming models only)
 *   - `{"type":"final","text":string}`
 *   - `{"type":"error","message":string}`
 *
 * Capture happens in the browser; the daemon reuses the CLI transcription
 * pipeline so provider credentials never leave the server.
 */
export function createVoiceWsConnectionHandler(
  boundWorkspace: string,
  deps: VoiceWsDeps = {},
): (ws: WebSocket, req: IncomingMessage) => void {
  const loadContext =
    deps.loadContext ??
    ((workspaceCwd: string) =>
      loadDaemonVoiceContext(workspaceCwd, {
        env: deps.env,
        workspaceTrusted: deps.isWorkspaceTrusted?.() ?? true,
      }));
  const openStream = deps.openStream ?? defaultOpenStream;
  const customTranscribe = deps.transcribe;
  const recordUsage = deps.recordUsage;
  // Kept only for direct embeds that have not supplied the daemon-wide
  // coordinator. Production always uses `acquireVoiceLease`.
  let activeSessions = 0;
  const acquireLocalLease = (): VoiceAdmissionResult => {
    if (activeSessions >= MAX_CONCURRENT_VOICE_SESSIONS) {
      return { kind: 'rejected', reason: 'capacity' };
    }
    activeSessions++;
    const controller = new AbortController();
    let released = false;
    const lease: VoiceAdmissionLease = {
      signal: controller.signal,
      release: () => {
        if (released) return;
        released = true;
        activeSessions--;
      },
    };
    return { kind: 'admitted', lease };
  };

  return (ws: WebSocket) => {
    const admission = (deps.acquireVoiceLease ?? acquireLocalLease)();
    if (admission.kind === 'rejected') {
      writeStderrLine('qwen serve: voice websocket rejected');
      try {
        if (admission.reason === 'draining') {
          ws.close(1012, 'Workspace removed');
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'error',
            message: 'Too many voice sessions in progress; try again shortly.',
          }),
        );
        ws.close(1013, 'busy');
      } catch {
        // ignore
      }
      return;
    }
    const lease = admission.lease;
    const acceptedAt = Date.now();
    writeStderrLine('qwen serve: voice websocket accepted');
    let released = false;
    const releaseSlot = () => {
      if (!released) {
        released = true;
        lease.release();
        writeStderrLine('qwen serve: voice websocket slot released');
      }
    };

    let state: 'idle' | 'active' | 'finalizing' | 'closed' = 'idle';
    let ctx: DaemonVoiceContext | undefined;
    let session: VoiceStreamSession | undefined;
    let sessionPromise: Promise<VoiceStreamSession> | undefined;
    const pcmChunks: Uint8Array[] = [];
    let bufferedBytes = 0;
    let audioBytes = 0;
    let queuedBytes = 0;
    let pendingOperations = 0;
    let contextMs: number | undefined;
    let streamOpenMs: number | undefined;
    let finalizeStartedAt: number | undefined;
    let finalizeMs: number | undefined;
    let summaryEmitted = false;
    let usage: { model: string; total: ProviderUsage } | undefined;
    const addUsage = (next: ProviderUsage, model: string): void => {
      const total = usage?.total;
      usage = {
        model,
        total: total
          ? {
              inputTokens: total.inputTokens + next.inputTokens,
              outputTokens: total.outputTokens + next.outputTokens,
              cachedTokens: total.cachedTokens + next.cachedTokens,
              totalTokens: total.totalTokens + next.totalTokens,
            }
          : next,
      };
    };
    const operationController = new AbortController();
    // Serialize message handling so async start/push/finalize never interleave.
    let chain: Promise<void> = Promise.resolve();

    const hardTimer = setTimeout(() => {
      if (state !== 'closed') fail('Voice session exceeded the time limit.');
    }, MAX_CONNECTION_MS);
    hardTimer.unref?.();

    // Read `state` through a helper so an async error path (e.g. a failed
    // `ensureStarted`) that flips it to 'closed' isn't flow-narrowed away by
    // an earlier guard.
    const isClosed = (): boolean => state === 'closed';

    const releaseSlotWhenIdle = (): void => {
      if (state === 'closed' && pendingOperations === 0) releaseSlot();
    };

    const sendJson = (obj: unknown): void => {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(JSON.stringify(obj));
        } catch {
          // socket already going away — nothing to do
        }
      }
    };

    function emitSummary(outcome: VoiceWsOutcome): void {
      if (summaryEmitted) return;
      summaryEmitted = true;
      const now = Date.now();
      const totalMs = Math.max(0, now - acceptedAt);
      const resolvedFinalizeMs =
        finalizeMs ??
        (finalizeStartedAt !== undefined
          ? Math.max(0, now - finalizeStartedAt)
          : undefined);
      const audioMs = Math.round(audioBytes / 32);
      const fields: string[] = [
        `ts=${new Date(now).toISOString()}`,
        `outcome=${outcome}`,
      ];
      if (ctx) {
        fields.push(`streaming=${ctx.streaming}`);
        const safeModel = sanitizeDaemonLogLine(ctx.voiceModel).replace(
          /\s+/g,
          '_',
        );
        if (safeModel.length > 0) {
          fields.push(`model=${safeModel}`);
        }
      }
      fields.push(`audioMs=${audioMs}`, `audioBytes=${audioBytes}`);
      if (contextMs !== undefined) fields.push(`contextMs=${contextMs}`);
      if (streamOpenMs !== undefined) {
        fields.push(`streamOpenMs=${streamOpenMs}`);
      }
      if (resolvedFinalizeMs !== undefined) {
        fields.push(`finalizeMs=${resolvedFinalizeMs}`);
      }
      fields.push(`totalMs=${totalMs}`);
      const summary = fields.join(' ');
      writeStderrLineSafe(`qwen serve: voice websocket summary ${summary}`);
      debugLogger.debug(`[voice-ws] summary ${summary}`);
    }

    function cleanup(): void {
      state = 'closed';
      clearTimeout(hardTimer);
      if (!operationController.signal.aborted) {
        operationController.abort(new Error('Voice connection closed.'));
      }
      if (session) {
        try {
          session.abort();
        } catch {
          // best effort
        }
        session = undefined;
      }
      sessionPromise = undefined;
      pcmChunks.length = 0;
      bufferedBytes = 0;
      queuedBytes = 0;
    }

    lease.signal.addEventListener(
      'abort',
      () => {
        if (state === 'closed') return;
        cleanup();
        emitSummary('closed');
        try {
          ws.close(1012, voiceLeaseCloseReason(lease.signal));
        } catch {
          // ignore
        }
        releaseSlotWhenIdle();
      },
      { once: true },
    );

    function fail(message: string): void {
      if (state === 'closed') return;
      writeStderrLine(`qwen serve: voice websocket failed: ${message}`);
      sendJson({ type: 'error', message });
      cleanup();
      emitSummary('failed');
      releaseSlotWhenIdle();
      try {
        ws.close(1011, 'voice error');
      } catch {
        // ignore
      }
    }

    async function ensureStarted(): Promise<void> {
      if (ctx) return;
      const contextStart = Date.now();
      try {
        ctx = loadContext(boundWorkspace);
      } catch (error) {
        contextMs = Math.max(0, Date.now() - contextStart);
        debugLogger.debug(
          `[voice-ws] load context error: ${errMessage(error)}`,
        );
        fail(voiceConfigErrorMessage(error));
        return;
      }
      contextMs = Math.max(0, Date.now() - contextStart);
      sendJson({
        type: 'ready',
        streaming: ctx.streaming,
        model: ctx.voiceModel,
      });
      if (ctx.streaming) {
        const callbacks: VoiceStreamCallbacks = {
          onInterim: (text) => sendJson({ type: 'interim', text }),
          onUsage: addUsage,
          onError: (error) => {
            debugLogger.debug(
              `[voice-ws] upstream error: ${errMessage(error)}`,
            );
            fail(GENERIC_TRANSCRIPTION_ERROR);
          },
        };
        const openStart = Date.now();
        const opening = openStream(ctx, callbacks, operationController.signal);
        sessionPromise = opening;
        let opened: VoiceStreamSession;
        try {
          opened = await opening;
        } catch (error) {
          streamOpenMs = Math.max(0, Date.now() - openStart);
          throw error;
        }
        streamOpenMs = Math.max(0, Date.now() - openStart);
        if (state === 'closed') {
          try {
            opened.abort();
          } catch {
            // best effort
          }
          return;
        }
        session = opened;
      }
      if (state === 'idle') state = 'active';
    }

    async function finalize(sessionId?: string): Promise<void> {
      if (state === 'closed' || state === 'finalizing') return;
      state = 'finalizing';
      finalizeStartedAt = Date.now();
      await ensureStarted();
      if (isClosed()) return;
      let transcript = '';
      if (ctx!.streaming) {
        const active =
          session ?? (sessionPromise ? await sessionPromise : undefined);
        if (isClosed()) return;
        if (active) {
          try {
            transcript = await active.finish();
          } finally {
            session = undefined;
          }
        }
      } else if (pcmChunks.length > 0) {
        if (customTranscribe) {
          const pcm =
            pcmChunks.length === 1
              ? pcmChunks[0]
              : Buffer.concat(pcmChunks, bufferedBytes);
          transcript = await customTranscribe(
            ctx!,
            pcm,
            operationController.signal,
            addUsage,
          );
        } else {
          transcript = await transcribeWav(
            ctx!,
            encodeWavChunks(pcmChunks, bufferedBytes),
            operationController.signal,
            addUsage,
          );
        }
      }
      if (isClosed()) return;
      sendJson({ type: 'final', text: transcript });
      finalizeMs = Math.max(0, Date.now() - finalizeStartedAt);
      if (sessionId && usage && recordUsage) {
        recordUsage(sessionId, {
          model: usage.model,
          source: 'voice',
          ...usage.total,
          durationMs: finalizeMs,
        }).catch((error: unknown) =>
          debugLogger.debug(
            `[voice-ws] usage not recorded: ${errMessage(error)}`,
          ),
        );
      }
      writeStderrLine('qwen serve: voice websocket finalized successfully');
      cleanup();
      emitSummary('finalized');
      releaseSlotWhenIdle();
      try {
        ws.close(1000, 'done');
      } catch {
        // ignore
      }
    }

    async function handleMessage(
      data: Buffer,
      isBinary: boolean,
    ): Promise<void> {
      if (state === 'closed' || state === 'finalizing') return;
      if (isBinary) {
        await ensureStarted();
        if (isClosed()) return;
        if (ctx!.streaming) {
          audioBytes += data.byteLength;
          const active =
            session ?? (sessionPromise ? await sessionPromise : undefined);
          active?.pushAudio(data);
        } else {
          if (bufferedBytes + data.byteLength > MAX_BATCH_AUDIO_BYTES) {
            fail('Recording is too long for transcription (max ~5 minutes).');
            return;
          }
          bufferedBytes += data.byteLength;
          audioBytes += data.byteLength;
          pcmChunks.push(data);
        }
        return;
      }
      const control = parseControl(data.toString('utf8'));
      if (!control) return;
      switch (control.type) {
        case 'start':
          writeStderrLine('qwen serve: voice websocket start received');
          await ensureStarted();
          return;
        case 'stop':
          writeStderrLine('qwen serve: voice websocket stop received');
          await finalize(control.sessionId);
          return;
        default:
          return;
      }
    }

    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buf = toBuffer(data);
      if (!isBinary) {
        const control = parseControl(buf.toString('utf8'));
        if (control?.type === 'abort') {
          writeStderrLine('qwen serve: voice websocket abort received');
          if (state !== 'closed') {
            cleanup();
            emitSummary('aborted');
          }
          try {
            ws.close(1000, 'aborted');
          } catch {
            // ignore
          }
          releaseSlotWhenIdle();
          return;
        }
      }
      const queuedSize = isBinary ? buf.byteLength : 0;
      if (queuedSize > 0) {
        queuedBytes += queuedSize;
        if (queuedBytes > MAX_QUEUED_AUDIO_BYTES) {
          fail('Queued voice audio exceeded the memory limit.');
          releaseSlotWhenIdle();
          return;
        }
      }
      chain = chain
        .then(async () => {
          pendingOperations++;
          try {
            await handleMessage(buf, isBinary);
          } finally {
            if (queuedSize > 0) {
              queuedBytes = Math.max(0, queuedBytes - queuedSize);
            }
            pendingOperations--;
            releaseSlotWhenIdle();
          }
        })
        .catch((error: unknown) => {
          debugLogger.debug(`[voice-ws] ${errMessage(error)}`);
          fail(voiceConfigErrorMessage(error));
          releaseSlotWhenIdle();
        });
    });
    ws.on('close', () => {
      if (state !== 'closed') {
        cleanup();
        emitSummary('closed');
      }
      releaseSlotWhenIdle();
    });
    ws.on('error', (error: Error) => {
      debugLogger.debug(`[voice-ws] socket error: ${error.message}`);
      if (state !== 'closed') {
        cleanup();
        emitSummary('closed');
      }
      releaseSlotWhenIdle();
    });
  };
}
