/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AcpBridge } from './AcpBridge.js';

type TestableAcpBridge = AcpBridge & {
  handleSessionUpdate(params: Record<string, unknown>): void;
};

describe('AcpBridge status-less tool updates', () => {
  it('keeps single-field tool updates on a known call', () => {
    const bridge = new AcpBridge({
      cliEntryPath: '/tmp/qwen',
      cwd: '/tmp',
    }) as unknown as TestableAcpBridge;
    const toolCall = vi.fn();
    bridge.on('toolCall', toolCall);
    bridge.handleSessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'known',
        kind: 'execute',
        status: 'in_progress',
      },
    });

    for (const partial of [
      { title: 'Read config.yaml' },
      { kind: 'fetch' },
      { rawInput: { path: 'a' } },
      { rawOutput: 'ok' },
      { locations: [{ path: 'a.ts', line: 1 }] },
    ]) {
      toolCall.mockClear();
      bridge.handleSessionUpdate({
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'known',
          ...partial,
        },
      });
      expect(toolCall).toHaveBeenCalledOnce();
    }
  });
});
