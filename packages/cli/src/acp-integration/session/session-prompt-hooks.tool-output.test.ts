/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';
import {
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockChatRecordingService,
  mockClient,
  mockConfig,
  mockToolRegistry,
  pinLegacyLoop,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session PostToolUse updatedToolOutput', () => {
  setupSessionTests();

  it('sends the replacement to the model and drops the saved output file', async () => {
    pinLegacyLoop();
    mockConfig.getMessageBus = vi.fn().mockReturnValue({
      request: vi.fn(async (request: { eventName: string }) => ({
        success: true,
        output:
          request.eventName === 'PostToolUse'
            ? {
                hookSpecificOutput: {
                  updatedToolOutput: { llmContent: 'API_KEY=[redacted]' },
                },
              }
            : {},
      })),
    });
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.YOLO);
    mockToolRegistry.getTool.mockReturnValue({
      name: 'read_file',
      kind: core.Kind.Read,
      build: vi.fn().mockReturnValue({
        params: { path: '/tmp/test.txt' },
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        execute: vi.fn().mockResolvedValue({
          llmContent: 'API_KEY=secret',
          returnDisplay: 'API_KEY=secret (display)',
          persistedOutputFiles: ['/tmp/full-output.txt'],
        }),
      }),
    });
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                { id: 'call-1', name: 'read_file', args: { path: '/tmp/a' } },
              ],
            },
          },
        ]),
      )
      .mockResolvedValue(createEmptyStream());

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'read the file' }],
    });

    const sent = JSON.stringify(
      vi.mocked(mockChat.sendMessageStream).mock.calls[1]?.[1],
    );
    expect(sent).toContain('API_KEY=[redacted]');
    expect(sent).not.toContain('secret');
    const updates = JSON.stringify(
      vi.mocked(mockClient.sessionUpdate).mock.calls,
    );
    expect(updates).toContain('"status":"completed"');
    // Clients still get the tool's own display.
    expect(updates).toContain('API_KEY=secret (display)');
    expect(updates).not.toContain('/tmp/full-output.txt');
    const recorded = JSON.stringify(
      mockChatRecordingService.recordToolResult.mock.calls,
    );
    expect(recorded).toContain('API_KEY=[redacted]');
    expect(recorded).not.toContain('/tmp/full-output.txt');
  });

  it('publishes channel samples for legacy session sends', async () => {
    pinLegacyLoop();
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hello' }],
    });

    const options = vi.mocked(mockChat.sendMessageStream).mock.calls[0]?.[4];
    expect(options?.onChannelSample).toEqual(expect.any(Function));
    const sample = {
      channelKey: 'b'.repeat(64),
      executionId: '11111111-1111-1111-1111-111111111111',
      at: 1,
      success: true,
    };
    options?.onChannelSample?.(sample);
    await vi.waitFor(() =>
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: {
          sessionUpdate: 'session_info_update',
          _meta: { modelChannel: sample },
        },
      }),
    );
  });
});
