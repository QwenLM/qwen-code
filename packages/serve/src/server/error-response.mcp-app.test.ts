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

describe('sendBridgeError MCP App call rejections', () => {
  it.each([
    ['mcp_app_call_duplicate', 'Duplicate MCP App call', 409],
    [
      'mcp_app_resource_unavailable',
      'MCP App resource is not available in this session',
      404,
    ],
    [
      'mcp_app_tool_unavailable',
      'MCP App tool is not available on this server',
      403,
    ],
  ] as const)(
    'maps %s to HTTP %d for both RequestError and serialized JSON-RPC error without 5xx logging',
    (errorKind, message, expectedStatus) => {
      const source = RequestError.invalidParams({ errorKind }, message);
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
          { route: 'POST /session/:id/mcp-app/tools/call' },
          daemonLog,
        );

        expect(status).toHaveBeenCalledWith(expectedStatus);
        expect(json).toHaveBeenCalledWith({
          error: source.message,
          code: errorKind,
        });
        expect(daemonLog.error).not.toHaveBeenCalled();
      }
    },
  );
});
