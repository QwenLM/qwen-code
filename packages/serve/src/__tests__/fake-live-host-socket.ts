/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import {
  LIVE_HOST_BUNDLE_ID,
  LIVE_HOST_PROTOCOL_VERSION,
} from '../live/types.js';

export class FakeLiveHostSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;

  send(): void {}

  close(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  hello(instanceNonce: string): void {
    this.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'host.hello',
          protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
          hostVersion: '1.0.0',
          bundleId: LIVE_HOST_BUNDLE_ID,
          instanceNonce,
          permissions: {
            microphone: 'granted',
            camera: 'granted',
            accessibility: 'granted',
            screenRecording: 'granted',
          },
          selfChecks: {
            audioInput: true,
            audioOutput: true,
            globalShortcut: true,
            appshot: true,
          },
        }),
      ),
      false,
    );
  }
}
