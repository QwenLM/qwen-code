/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Dispatcher, WebSocket } from 'undici/index.js';
import { getMonitorSocketDispatcher } from '../utils/fetch.js';
import {
  ExecutionLifecycleService,
  type ExecutionTaskMetadata,
} from './executionLifecycleService.js';

export interface MonitorSocketSource {
  url: string;
  protocols?: string[];
}

const MAX_FRAME_BYTES = 1_048_576;

/** Undici omits the HTTP and network causes from its WebSocket error event. */
function openSocket(url: URL, protocols: string[], dispatcher: Dispatcher) {
  let handshakeNotice: string | undefined;
  const handshake = dispatcher.compose((dispatch) => (options, handler) => {
    const onResponseStart = handler.onResponseStart?.bind(handler);
    handler.onResponseStart = (controller, status, headers, message) => {
      if (status >= 200)
        handshakeNotice = `[WebSocket upgrade rejected: HTTP ${status}]`;
      onResponseStart?.(controller, status, headers, message);
    };
    const onUpgrade = handler.onRequestUpgrade?.bind(handler);
    handler.onRequestUpgrade = (controller, status, headers, stream) => {
      const selected = headers['sec-websocket-protocol'];
      if (!selected && protocols.length) {
        handshakeNotice = '[WebSocket error: Server sent no subprotocol]';
      } else if (selected && !protocols.includes(String(selected))) {
        handshakeNotice = protocols.length
          ? '[WebSocket error: Server sent an invalid subprotocol]'
          : '[WebSocket error: Server sent a subprotocol but none was requested]';
      }
      onUpgrade?.(controller, status, headers, stream);
    };
    const onError = handler.onResponseError?.bind(handler);
    handler.onResponseError = (controller, error) => {
      handshakeNotice ??= `[WebSocket error: ${error.message}]`;
      onError?.(controller, error);
    };
    return dispatch(options, handler);
  });
  // Undici folds case when checking constructor arguments. Put preceding
  // tokens in the header so it checks the reply against the full ordered list.
  const socket = new WebSocket(url, {
    dispatcher: handshake,
    protocols: protocols.slice(-1),
    headers:
      protocols.length > 1
        ? { 'Sec-WebSocket-Protocol': protocols.slice(0, -1).join(', ') }
        : undefined,
  });
  return { socket, handshakeNotice: () => handshakeNotice };
}

export async function startMonitorSocket(
  source: MonitorSocketSource,
  description: string,
  metadata: ExecutionTaskMetadata,
  delivery: {
    onData: (data: string) => void;
    onNotice: (notice: string) => void;
    flush: () => void;
  },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const url = new URL(source.url);
  const dispatcher = await getMonitorSocketDispatcher(url);
  signal.throwIfAborted();
  const { socket, handshakeNotice } = openSocket(
    url,
    source.protocols ?? [],
    dispatcher,
  );
  const disconnect = () => {
    signal.removeEventListener('abort', abort);
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    socket.close();
  };
  const handle = ExecutionLifecycleService.createExecution(
    '',
    () => {
      disconnect();
    },
    'websocket',
    undefined,
    description,
    'notify',
    metadata,
  );
  const id = handle.pid!;
  const abort = () => {
    void ExecutionLifecycleService.kill(id);
  };
  const end = (notice: string) => {
    delivery.onNotice(notice);
    disconnect();
    ExecutionLifecycleService.completeExecution(id, {
      aborted: true,
      exitCode: 130,
    });
  };

  let opened = false;
  socket.onopen = () => {
    opened = true;
  };
  socket.binaryType = 'arraybuffer';
  socket.onmessage = ({ data }) => {
    const bytes =
      typeof data === 'string'
        ? Buffer.byteLength(data)
        : (data as ArrayBuffer).byteLength;
    if (bytes > MAX_FRAME_BYTES) {
      end(
        `[Dropped ${bytes}-byte frame (exceeds ${MAX_FRAME_BYTES}); closing]`,
      );
      return;
    }
    delivery.onData(
      typeof data === 'string'
        ? `${data}\n`
        : `[binary frame, ${bytes} bytes]\n`,
    );
  };
  socket.onerror = (event) => {
    const notice = handshakeNotice();
    const message = event.error?.message || event.message;
    if (notice) delivery.onNotice(notice);
    else if (message || !opened)
      delivery.onNotice(`[WebSocket error: ${message || 'Connection failed'}]`);
  };
  socket.onclose = ({ code, reason }) => {
    const closeLine = `[WebSocket closed: ${code}${reason ? ' ' + reason : ''}]`;
    if (code === 1000) {
      delivery.onData(`${closeLine}\n`);
      disconnect();
      ExecutionLifecycleService.completeExecution(id, {
        exitCode: 0,
      });
      return;
    }
    delivery.flush();
    end(closeLine);
  };
  signal.addEventListener('abort', abort, { once: true });
  ExecutionLifecycleService.background(id, 'model');
  // Detach from the foreground tool-call signal immediately after backgrounding
  // so user Esc / turn cancellation never kills an active background monitor.
  signal.removeEventListener('abort', abort);
  return handle;
}
