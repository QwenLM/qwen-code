/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response } from 'express';
import { RequestError } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonLogger } from '../daemon-logger.js';
import { sendBridgeError } from './error-response.js';

function responseMock() {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  return {
    response: { status, json } as unknown as Response,
    status,
    json,
  };
}

describe('sendBridgeError harness_transcript_active rejection', () => {
  it('maps harness_transcript_active to HTTP 409 without 5xx error logging', () => {
    const source = RequestError.internalError(
      { errorKind: 'harness_transcript_active', sessionId: 'sess-1' },
      'Session "sess-1" has an active 1.x (Harness) transcript and cannot be resumed on the 0.x engine.',
    );

    for (const error of [
      source,
      JSON.parse(JSON.stringify(source.toErrorResponse())),
    ] as unknown[]) {
      const { response, status, json } = responseMock();
      const daemonLog = {
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      } as unknown as DaemonLogger;

      sendBridgeError(
        response,
        error,
        { route: 'POST /session/:id/load', sessionId: 'sess-1' },
        daemonLog,
      );

      expect(status).toHaveBeenCalledWith(409);
      expect(json).toHaveBeenCalledWith({
        error: source.message,
        code: 'harness_transcript_active',
        errorKind: 'harness_transcript_active',
        sessionId: 'sess-1',
      });
      expect(daemonLog.error).not.toHaveBeenCalled();
    }
  });
});
