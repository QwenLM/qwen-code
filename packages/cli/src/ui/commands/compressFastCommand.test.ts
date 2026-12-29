/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatCompressionInfo, LlmClient } from '@qwen-code/qwen-code-core';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { compressFastCommand } from './compressFastCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';

describe('compressFastCommand', () => {
  let context: ReturnType<typeof createMockCommandContext>;
  let mockTryCompressChatFast: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockTryCompressChatFast = vi.fn();
    context = createMockCommandContext({
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });
  });

  it('should do nothing if a compression is already pending', async () => {
    context.ui.pendingItem = {
      type: MessageType.COMPRESSION,
      compression: {
        isPending: true,
        originalTokenCount: null,
        newTokenCount: null,
        compressionStatus: null,
      },
    };
    await compressFastCommand.action!(context, '');
    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: 'Already compressing, wait for previous request to complete',
      }),
      expect.any(Number),
    );
    expect(mockTryCompressChatFast).not.toHaveBeenCalled();
  });

  it('should call tryCompressChatFast without arguments', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    await compressFastCommand.action!(context, '');

    expect(mockTryCompressChatFast).toHaveBeenCalledWith();
  });

  it('should reject trailing text in ACP mode', async () => {
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      invocation: {
        raw: '/compress-fast continue investigating',
        name: 'compress-fast',
        args: 'continue investigating',
      },
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'The /compress-fast command does not accept arguments.',
    });
    expect(mockTryCompressChatFast).not.toHaveBeenCalled();
  });

  it('should accept whitespace-only arguments in ACP mode', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      invocation: {
        raw: '/compress-fast   ',
        name: 'compress-fast',
        args: '   ',
      },
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');
    expect(result?.type).toBe('stream_messages');
    const messages = [];
    if (result?.type === 'stream_messages') {
      for await (const message of result.messages) {
        messages.push(message);
      }
    }

    expect(messages).toEqual([
      {
        messageType: 'info',
        content: 'Compressing context (fast)...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'info',
        content: 'Context compressed (200 -> 100).',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 100,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
        },
      },
    ]);
    expect(mockTryCompressChatFast).toHaveBeenCalledWith();
  });

  it.each<[boolean, boolean, string]>([
    [false, true, 'Context compressed (200 -> ~100).'],
    [true, false, 'Context compressed (~200 -> 100).'],
  ])(
    'should pair ACP counts with their estimate flags (original=%s, new=%s)',
    async (
      originalTokenCountIsEstimated,
      newTokenCountIsEstimated,
      expectedContent,
    ) => {
      context.executionMode = 'acp';
      mockTryCompressChatFast.mockResolvedValue({
        originalTokenCount: 200,
        newTokenCount: 100,
        originalTokenCountIsEstimated,
        newTokenCountIsEstimated,
        compressionStatus: CompressionStatus.COMPRESSED,
      } satisfies ChatCompressionInfo);

      const result = await compressFastCommand.action!(context, '');
      expect(result?.type).toBe('stream_messages');
      const messages = [];
      if (result?.type === 'stream_messages') {
        for await (const message of result.messages) {
          messages.push(message);
        }
      }

      expect(messages).toEqual([
        {
          messageType: 'info',
          content: 'Compressing context (fast)...',
          contextCompression: { phase: 'progress' },
        },
        {
          messageType: 'info',
          content: expectedContent,
          contextCompression: {
            phase: 'done',
            originalTokenCount: 200,
            newTokenCount: 100,
            originalTokenCountIsEstimated,
            newTokenCountIsEstimated,
          },
        },
      ]);
    },
  );

  it('should mark the ACP no-op result as terminal', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 100,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.NOOP,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');
    expect(result?.type).toBe('stream_messages');
    const messages = [];
    if (result?.type === 'stream_messages') {
      for await (const message of result.messages) {
        messages.push(message);
      }
    }

    expect(messages).toEqual([
      {
        messageType: 'info',
        content: 'Compressing context (fast)...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'info',
        content: 'No compression needed.',
        // Terminal, so a client replaces its pending row in place instead of
        // merging this frame into it and losing the sentence.
        contextCompression: { phase: 'noop' },
      },
    ]);
  });

  it('should display compression result on success (interactive)', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    await compressFastCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          originalTokenCount: 200,
          newTokenCount: 100,
          compressionStatus: CompressionStatus.COMPRESSED,
          compressionKind: 'fast',
        },
      },
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).toHaveBeenLastCalledWith(null);
  });

  it('should show "No compression needed" when tokens unchanged', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 100,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.NOOP,
    } satisfies ChatCompressionInfo);

    await compressFastCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.INFO,
        text: 'No compression needed.',
      }),
      expect.any(Number),
    );
  });

  // Issue #9309: the fast-compression banner mixes an API-reported baseline
  // with a locally adjusted count, so the UI item must carry per-side
  // provenance for the renderer to mark estimated numbers.
  it('should pass token-count provenance to the compression item (interactive)', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    await compressFastCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          originalTokenCount: 200,
          newTokenCount: 100,
          compressionStatus: CompressionStatus.COMPRESSED,
          compressionKind: 'fast',
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      expect.any(Number),
    );
  });

  it('should mark estimated counts in the non-interactive message', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Context compressed (200 -> ~100).',
    });
  });

  it('should handle errors gracefully', async () => {
    const error = new Error('Compression failed');
    mockTryCompressChatFast.mockRejectedValue(error);

    await compressFastCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: `Failed to compress chat history: ${error.message}`,
      }),
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  it('should return error message in non-interactive mode', async () => {
    const error = new Error('Compression failed');
    mockTryCompressChatFast.mockRejectedValue(error);

    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: `Failed to compress chat history: ${error.message}`,
    });
  });

  it('should return info message in non-interactive mode on success', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Context compressed (200 -> 100).',
    });
  });
});
