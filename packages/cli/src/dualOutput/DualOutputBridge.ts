/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createWriteStream,
  fstatSync,
  openSync,
  constants,
  type WriteStream,
} from 'node:fs';
import type {
  Config,
  ServerLlmStreamEvent,
  ToolCallRequestInfo,
  ToolCallResponseInfo,
} from '@qwen-code/qwen-code-core';
import type { PermissionSuggestion } from '../nonInteractive/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { Part } from '@google/genai';
import { StreamJsonOutputAdapter } from '../nonInteractive/io/index.js';
import { reportChatRecordingFailureToAdapter } from '../nonInteractive/chat-recording-failure.js';

const debugLogger = createDebugLogger('DUAL_OUTPUT');

/**
 * Structured-event kinds this bridge version is known to emit. Exposed to
 * consumers in `session_start.data.supported_events` so they can
 * feature-detect rather than sniffing the stream or hard-coding a minimum
 * CLI version.
 *
 * When adding a new event kind, append it here and bump the handshake
 * `protocol_version` below so consumers can gate on the combination.
 */
export const SUPPORTED_EVENTS = [
  'system',
  'user',
  'assistant',
  'stream_event',
  'result',
  'control_request',
  'control_response',
] as const;

/**
 * Monotonically-increasing integer bumped whenever the wire protocol
 * changes in a way consumers might care about (new event types,
 * new payload fields that are not purely additive, etc.).
 *
 * History:
 *   1 — initial release (session_start, session_end, full stream-json).
 *   2 — textual tool_result content is bounded for transport.
 *   3 — one `message.id` per model response, with block indexes continuing
 *       across the snapshots that share it.
 */
export const DUAL_OUTPUT_PROTOCOL_VERSION = 3;

/**
 * Maximum bytes buffered in the Node.js WriteStream before the bridge
 * self-disables. Guards against unbounded memory growth when the output
 * target is a FIFO opened with O_RDWR (no EPIPE on reader disconnect).
 */
const MAX_BUFFERED_BYTES = 1024 * 1024; // 1 MB

/**
 * Optional metadata wired into the `session_start` capability handshake.
 */
export interface DualOutputBridgeOptions {
  /** CLI version string (e.g. "0.14.5"). Surfaced in session_start. */
  version?: string;
}

/**
 * Bridges TUI-mode events to a sidecar StreamJsonOutputAdapter that writes
 * structured JSON events to a secondary output channel (fd or file).
 *
 * This enables "dual output" mode: the TUI renders normally on stdout while
 * a parallel JSON event stream is emitted on a separate channel for
 * programmatic consumption by IDE extensions, web frontends, CI pipelines, etc.
 *
 * Usage:
 *   qwen --json-fd 3        # JSON events written to fd 3
 *   qwen --json-file /path  # JSON events written to file/FIFO
 */
export class DualOutputBridge {
  private readonly adapter: StreamJsonOutputAdapter;
  private readonly stream: WriteStream;
  private readonly sessionId: string;
  private active = true;
  private shutdownPromise: Promise<void> | null = null;
  private readonly unsubscribeRecordingFailure: () => void;

  constructor(
    config: Config,
    target: { fd: number } | { filePath: string },
    options: DualOutputBridgeOptions = {},
  ) {
    this.sessionId = config.getSessionId();
    if ('fd' in target) {
      // Reject stdin/stdout/stderr to prevent corrupting TUI output
      if (target.fd <= 2) {
        throw new Error(
          `--json-fd ${target.fd}: file descriptors 0 (stdin), 1 (stdout), and 2 (stderr) ` +
            'are reserved. Use fd 3 or higher.',
        );
      }
      // Validate fd is open before attempting to use it
      try {
        fstatSync(target.fd);
      } catch {
        throw new Error(
          `--json-fd ${target.fd}: file descriptor is not open. ` +
            'The caller must provide this fd via spawn stdio configuration ' +
            'or shell redirection (e.g., 3>/tmp/events.jsonl).',
        );
      }
      this.stream = createWriteStream('', { fd: target.fd });
    } else {
      // Open with O_WRONLY|O_NONBLOCK to avoid blocking the event loop on FIFOs.
      // On FIFO, a regular open(O_WRONLY) blocks until a reader connects.
      // O_NONBLOCK makes openSync return immediately; if no reader is
      // connected yet (ENXIO), the catch block below retries with O_RDWR.
      try {
        const fd = openSync(
          target.filePath,
          constants.O_WRONLY | constants.O_NONBLOCK,
        );
        this.stream = createWriteStream('', { fd });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENXIO') {
          // FIFO with no reader connected yet. Use O_RDWR | O_NONBLOCK so
          // the open returns immediately (POSIX: process is both reader and
          // writer, satisfying the "at least one reader" requirement).
          // Trade-off: EPIPE won't fire on reader disconnect; the bridge
          // self-disables when the pipe buffer fills instead.
          try {
            const fd = openSync(
              target.filePath,
              constants.O_RDWR | constants.O_NONBLOCK,
            );
            this.stream = createWriteStream('', { fd });
          } catch (retryErr) {
            if ((retryErr as NodeJS.ErrnoException).code === 'EACCES') {
              throw new Error(
                `--json-file "${target.filePath}": permission denied opening FIFO for read-write. ` +
                  'Check read/write permissions on the file and its parent directories, ' +
                  'or start a reader before launching Qwen Code.',
              );
            }
            throw retryErr;
          }
        } else if (code === 'ENOENT') {
          // Regular file doesn't exist yet — create it.
          this.stream = createWriteStream(target.filePath, { flags: 'w' });
        } else {
          throw err;
        }
      }
    }

    this.stream.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') {
        debugLogger.warn('DualOutput: consumer disconnected, disabling');
      } else if (code === 'ERR_SYSTEM_ERROR') {
        debugLogger.warn(
          'DualOutput: system error on stream, disabling:',
          (err as NodeJS.ErrnoException).message,
        );
      } else {
        debugLogger.error('DualOutput stream error:', err);
      }
      // Disable on any stream error to prevent repeated write failures
      this.active = false;
    });

    this.adapter = new StreamJsonOutputAdapter(
      config,
      true, // includePartialMessages — always emit streaming events
      this.stream,
    );
    this.unsubscribeRecordingFailure =
      typeof config.onChatRecordingFailure === 'function'
        ? config.onChatRecordingFailure((event) => {
            this.emitRecordingFailure(event);
          })
        : () => {};

    // Announce the session immediately so consumers can correlate the channel
    // with a session before any other event arrives. The data payload also
    // serves as a capability handshake: consumers can read `protocol_version`
    // and `supported_events` to feature-detect without sniffing the stream.
    try {
      this.adapter.emitSystemMessage('session_start', {
        session_id: this.sessionId,
        cwd: process.cwd(),
        protocol_version: DUAL_OUTPUT_PROTOCOL_VERSION,
        version: options.version,
        supported_events: [...SUPPORTED_EVENTS],
      });
    } catch (err) {
      debugLogger.error('DualOutput session_start error:', err);
      this.active = false;
    }
  }

  processEvent(event: ServerLlmStreamEvent): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.processEvent(event);
    } catch (err) {
      debugLogger.error('DualOutput processEvent error:', err);
      this.active = false;
    }
  }

  startAssistantMessage(): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.startAssistantMessage();
    } catch (err) {
      debugLogger.error('DualOutput startAssistantMessage error:', err);
      this.active = false;
    }
  }

  finalizeAssistantMessage(): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.finalizeAssistantMessage();
    } catch (err) {
      debugLogger.error('DualOutput finalizeAssistantMessage error:', err);
      this.active = false;
    }
  }

  emitUserMessage(parts: Part[]): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitUserMessage(parts);
    } catch (err) {
      debugLogger.error('DualOutput emitUserMessage error:', err);
      this.active = false;
    }
  }

  emitToolResult(
    request: ToolCallRequestInfo,
    response: ToolCallResponseInfo,
  ): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitToolResult(request, response);
    } catch (err) {
      debugLogger.error('DualOutput emitToolResult error:', err);
      this.active = false;
    }
  }

  /** Whether the underlying stream is still writable. */
  get isConnected(): boolean {
    return this.active;
  }

  private disableIfBufferOverflowed(): void {
    if (this.stream.writableLength > MAX_BUFFERED_BYTES) {
      debugLogger.warn(
        'DualOutput: buffered data exceeds limit, disabling (no consumer draining?)',
      );
      this.active = false;
      this.stream.destroy();
    }
  }

  /**
   * Emits a `can_use_tool` permission request so an external consumer can
   * approve or deny the tool call. Pairs with {@link emitControlResponse}.
   */
  emitPermissionRequest(
    requestId: string,
    toolName: string,
    toolUseId: string,
    input: unknown,
    blockedPath: string | null = null,
    permissionSuggestions: PermissionSuggestion[] | null = null,
  ): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitPermissionRequest(
        requestId,
        toolName,
        toolUseId,
        input,
        blockedPath,
        permissionSuggestions,
      );
    } catch (err) {
      debugLogger.error('DualOutput emitPermissionRequest error:', err);
      this.active = false;
    }
  }

  /**
   * Emits the result of a permission decision (made either in the TUI or by
   * the external consumer) so all observers stay in sync.
   */
  emitControlResponse(requestId: string, allowed: boolean): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitControlResponse(requestId, allowed);
    } catch (err) {
      debugLogger.error('DualOutput emitControlResponse error:', err);
      this.active = false;
    }
  }

  /**
   * Emits a `control_response` with subtype `error` — used when an external
   * `confirmation_response` cannot be satisfied (unknown request_id, the
   * tool call already resolved, stream already closed, etc.). Lets
   * consumers retry or surface the error instead of silently hanging.
   */
  emitControlError(requestId: string, message: string): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitControlError(requestId, message);
    } catch (err) {
      debugLogger.error('DualOutput emitControlError error:', err);
      this.active = false;
    }
  }

  /** General-purpose system event escape hatch. */
  emitSystemMessage(subtype: string, data?: unknown): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      this.adapter.emitSystemMessage(subtype, data);
    } catch (err) {
      debugLogger.error('DualOutput emitSystemMessage error:', err);
      this.active = false;
    }
  }

  private emitRecordingFailure(
    event: Parameters<typeof reportChatRecordingFailureToAdapter>[1],
  ): void {
    if (!this.active) return;
    this.disableIfBufferOverflowed();
    if (!this.active) return;
    try {
      reportChatRecordingFailureToAdapter(this.adapter, event);
    } catch (err) {
      debugLogger.error('DualOutput recording failure output error:', err);
      this.active = false;
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.unsubscribeRecordingFailure();
    // Try to emit session_end before tearing the stream down so consumers
    // get a definitive termination signal rather than inferring it from
    // EPIPE. Failures here are swallowed — the stream may already be in an
    // error state if the consumer disconnected first.
    if (this.active) {
      try {
        this.adapter.emitSystemMessage('session_end', {
          session_id: this.sessionId,
        });
      } catch {
        // ignore — stream likely already closed
      }
    }
    this.active = false;
    this.shutdownPromise = new Promise((resolve) => {
      if (this.stream.closed || this.stream.destroyed) {
        resolve();
        return;
      }

      const cleanup = () => {
        this.stream.off('close', onClose);
        this.stream.off('error', onError);
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        debugLogger.debug('DualOutput: stream error during shutdown:', err);
      };

      this.stream.once('close', onClose);
      this.stream.once('error', onError);

      try {
        this.stream.end();
      } catch (err) {
        cleanup();
        debugLogger.debug('DualOutput: stream end error during shutdown:', err);
        resolve();
      }
    });
    return this.shutdownPromise;
  }
}
