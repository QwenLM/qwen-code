/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatCompressionInfo, LlmClient } from '@qwen-code/qwen-code-core';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { compressCommand } from './compressCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';

describe('compressCommand', () => {
  let context: ReturnType<typeof createMockCommandContext>;
  let mockTryCompressChat: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockTryCompressChat = vi.fn();
    context = createMockCommandContext({
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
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
    await compressCommand.action!(context, '');
    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: 'Already compressing, wait for previous request to complete',
      }),
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).not.toHaveBeenCalled();
    expect(mockTryCompressChat).not.toHaveBeenCalled();
  });

  it('should set pending item, call tryCompressChat, and add result on success', async () => {
    const compressedResult: ChatCompressionInfo = {
      originalTokenCount: 200,
      compressionStatus: CompressionStatus.COMPRESSED,
      newTokenCount: 100,
    };
    mockTryCompressChat.mockResolvedValue(compressedResult);

    await compressCommand.action!(context, '');

    expect(context.ui.setPendingItem).toHaveBeenNthCalledWith(1, {
      type: MessageType.COMPRESSION,
      compression: {
        isPending: true,
        compressionStatus: null,
        originalTokenCount: null,
        newTokenCount: null,
      },
    });

    expect(mockTryCompressChat).toHaveBeenCalledWith(
      expect.stringMatching(/^compress-\d+$/),
      true,
      undefined,
      undefined,
    );

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          compressionStatus: CompressionStatus.COMPRESSED,
          originalTokenCount: 200,
          newTokenCount: 100,
          compressionKind: 'summarize',
        },
      },
      expect.any(Number),
    );

    expect(context.ui.setPendingItem).toHaveBeenNthCalledWith(2, null);
  });

  it('should display warning when compaction model was swapped', async () => {
    const compressedResult: ChatCompressionInfo = {
      originalTokenCount: 200,
      compressionStatus: CompressionStatus.COMPRESSED,
      newTokenCount: 100,
      warning: 'Compaction model "small" context window too small',
    };
    mockTryCompressChat.mockResolvedValue(compressedResult);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: '⚠️ Compaction model "small" context window too small',
      },
      expect.any(Number),
    );
  });

  it('should add an error message if tryCompressChat returns falsy', async () => {
    mockTryCompressChat.mockResolvedValue(null);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: 'Failed to compress chat history.',
      }),
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  it('should keep compression failure statuses in the interactive history', async () => {
    const failedResult: ChatCompressionInfo = {
      originalTokenCount: 100000,
      newTokenCount: 100000,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    };
    mockTryCompressChat.mockResolvedValue(failedResult);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
          originalTokenCount: 100000,
          newTokenCount: 100000,
          compressionKind: 'summarize',
        },
      },
      expect.any(Number),
    );
  });

  // Issue #9309: after /compress-fast the summarize banner is measured on a
  // different scale (local history-only estimate vs the fast banner's
  // API-reported baseline), so the compression item must carry per-side
  // provenance for the renderer to mark estimated numbers.
  it('should pass token-count provenance to the compression item (interactive)', async () => {
    // Asymmetric flags so a swapped provenance assignment is detectable.
    mockTryCompressChat.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: false,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          compressionStatus: CompressionStatus.COMPRESSED,
          originalTokenCount: 200,
          newTokenCount: 100,
          compressionKind: 'summarize',
          originalTokenCountIsEstimated: true,
          newTokenCountIsEstimated: false,
        },
      },
      expect.any(Number),
    );
  });

  it('passes the abort signal to compression and stops silently when aborted', async () => {
    const controller = new AbortController();
    mockTryCompressChat.mockImplementation(
      (_promptId: string, _isFinal: boolean, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          expect(signal).toBe(controller.signal);
          signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const ctx = createMockCommandContext({
      services: context.services,
      abortSignal: controller.signal,
    });

    const pending = compressCommand.action!(ctx, '');
    await Promise.resolve();
    controller.abort();

    await expect(pending).resolves.toBeUndefined();
    expect(mockTryCompressChat).toHaveBeenCalledWith(
      expect.stringMatching(/^compress-\d+$/),
      true,
      controller.signal,
      undefined,
    );
    expect(ctx.ui.addItem).not.toHaveBeenCalled();
    expect(ctx.ui.setPendingItem).toHaveBeenLastCalledWith(null);
  });

  it('stops the ACP stream silently when compression resolves after abort', async () => {
    const controller = new AbortController();
    let resolveCompression!: (value: ChatCompressionInfo) => void;
    let markStarted!: () => void;
    const compressionStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    mockTryCompressChat.mockImplementation(
      (_promptId: string, _isFinal: boolean, signal?: AbortSignal) => {
        expect(signal).toBe(controller.signal);
        return new Promise<ChatCompressionInfo>((resolve) => {
          markStarted();
          resolveCompression = resolve;
        });
      },
    );
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: context.services,
      abortSignal: controller.signal,
    });

    const result = await compressCommand.action!(ctx, '');
    expect(result?.type).toBe('stream_messages');
    const messages = [];
    if (result?.type === 'stream_messages') {
      const iterator = result.messages[Symbol.asyncIterator]();
      messages.push((await iterator.next()).value);
      const settled = iterator.next();
      await compressionStarted;
      controller.abort();
      resolveCompression({
        originalTokenCount: 100,
        newTokenCount: 50,
        compressionStatus: CompressionStatus.COMPRESSED,
      });
      expect((await settled).done).toBe(true);
    }

    expect(messages).toEqual([
      {
        messageType: 'info',
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
    ]);
  });

  it('stops the ACP stream silently when compression rejects after abort', async () => {
    const controller = new AbortController();
    let markStarted!: () => void;
    const compressionStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    mockTryCompressChat.mockImplementation(
      (_promptId: string, _isFinal: boolean, signal?: AbortSignal) =>
        new Promise<ChatCompressionInfo>((_resolve, reject) => {
          expect(signal).toBe(controller.signal);
          markStarted();
          signal?.addEventListener('abort', () =>
            reject(new Error('aborted after cancel')),
          );
        }),
    );
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: context.services,
      abortSignal: controller.signal,
    });

    const result = await compressCommand.action!(ctx, '');
    expect(result?.type).toBe('stream_messages');
    const messages = [];
    if (result?.type === 'stream_messages') {
      const iterator = result.messages[Symbol.asyncIterator]();
      messages.push((await iterator.next()).value);
      const settled = iterator.next();
      await compressionStarted;
      controller.abort();
      expect((await settled).done).toBe(true);
    }

    expect(messages).toEqual([
      {
        messageType: 'info',
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
    ]);
  });

  it('should return an error in non-interactive mode for compression failure statuses', async () => {
    const failedResult: ChatCompressionInfo = {
      originalTokenCount: 100000,
      newTokenCount: 100000,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    };
    mockTryCompressChat.mockResolvedValue(failedResult);
    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: context.services,
    });

    await expect(compressCommand.action!(ctx, '')).resolves.toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Could not compress chat history due to an API error.',
    });
  });

  it('should yield an ACP error for compression failure statuses', async () => {
    const failedResult: ChatCompressionInfo = {
      originalTokenCount: 100000,
      newTokenCount: 100000,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    };
    mockTryCompressChat.mockResolvedValue(failedResult);
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: context.services,
    });

    const result = await compressCommand.action!(ctx, '');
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
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'error',
        content: 'Could not compress chat history due to an API error.',
      },
    ]);
  });

  it('includes apiErrorDetail in interactive, non-interactive, and ACP failure outputs', async () => {
    const failedResult: ChatCompressionInfo = {
      originalTokenCount: 100000,
      newTokenCount: 100000,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
      apiErrorDetail: 'HTTP 429 (rate-limit)',
    };
    mockTryCompressChat.mockResolvedValue(failedResult);

    // Interactive mode preserves apiErrorDetail on the compression history item.
    await compressCommand.action!(context, '');
    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
          originalTokenCount: 100000,
          newTokenCount: 100000,
          compressionKind: 'summarize',
          apiErrorDetail: 'HTTP 429 (rate-limit)',
        },
      },
      expect.any(Number),
    );

    // Non-interactive mode surfaces the detail in the returned error message.
    const nonInteractiveCtx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: context.services,
    });
    await expect(
      compressCommand.action!(nonInteractiveCtx, ''),
    ).resolves.toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'Could not compress chat history due to an API error: HTTP 429 (rate-limit).',
    });

    // ACP mode yields the detailed error text so daemon/Web Shell display it.
    const acpCtx = createMockCommandContext({
      executionMode: 'acp',
      services: context.services,
    });
    const acpResult = await compressCommand.action!(acpCtx, '');
    const acpMessages = [];
    if (acpResult?.type === 'stream_messages') {
      for await (const message of acpResult.messages) {
        acpMessages.push(message);
      }
    }
    expect(acpMessages).toEqual([
      {
        messageType: 'info',
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'error',
        content:
          'Could not compress chat history due to an API error: HTTP 429 (rate-limit).',
      },
    ]);
  });

  it('carries the ACP truncation notice on its own key', async () => {
    const long = 'x'.repeat(3000);
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
      invocation: { raw: `/compress ${long}`, name: 'compress', args: long },
    });

    const result = await compressCommand.action!(ctx, '');
    const messages = [];
    if (result?.type === 'stream_messages') {
      for await (const message of result.messages) {
        messages.push(message);
      }
    }

    // The notice keeps the daemon's sentence for text-only hosts, and carries
    // the payload on its own key: the result frame merges into the same block
    // and would overwrite a shared one.
    expect(messages[0]).toEqual({
      messageType: 'info',
      content: expect.stringContaining('truncated'),
      contextCompressionNotice: {
        phase: 'notice',
        instructionsLimit: 2000,
      },
    });
    expect(messages[1]).toMatchObject({
      contextCompression: { phase: 'progress' },
    });
  });

  it('should mark estimated counts in the non-interactive message', async () => {
    // Asymmetric flags mirror the real post-/compress-fast scenario and catch
    // a swapped flag-argument mutation at the formatTokenCount call sites.
    mockTryCompressChat.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: false,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Context compressed (~200 -> 100).',
    });
  });

  it('should mark estimated counts in the ACP stream_messages branch', async () => {
    // Asymmetric flags mirror the real post-/compress-fast scenario and catch
    // a swapped flag-argument mutation at the ACP formatTokenCount site.
    mockTryCompressChat.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: false,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressCommand.action!(ctx, '');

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
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'info',
        content: 'Context compressed (~200 -> 100).',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 100,
          originalTokenCountIsEstimated: true,
          newTokenCountIsEstimated: false,
        },
      },
    ]);
  });

  it('should carry a compaction warning on the ACP result payload', async () => {
    // A host that renders the result in its own language reads the warning from
    // this payload, so one that rode only the English sentence would be lost.
    mockTryCompressChat.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
      warning: 'Compaction model "small" context window too small',
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressCommand.action!(ctx, '');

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
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'info',
        content:
          'Context compressed (200 -> 100).\n⚠️ Compaction model "small" context window too small',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 100,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
          warning: 'Compaction model "small" context window too small',
        },
      },
    ]);
  });

  it('should add an error message if tryCompressChat throws', async () => {
    const error = new Error('Compression failed');
    mockTryCompressChat.mockRejectedValue(error);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: `Failed to compress chat history: ${error.message}`,
      }),
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  it('should clear the pending item in a finally block', async () => {
    mockTryCompressChat.mockRejectedValue(new Error('some error'));
    await compressCommand.action!(context, '');
    expect(context.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  describe('custom instructions argument', () => {
    beforeEach(() => {
      mockTryCompressChat.mockResolvedValue({
        originalTokenCount: 200,
        compressionStatus: CompressionStatus.COMPRESSED,
        newTokenCount: 100,
      } satisfies ChatCompressionInfo);
    });

    it('forwards trimmed instructions as the 4th argument', async () => {
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: {
          raw: '/compress   focus on auth bug   ',
          name: 'compress',
          args: '  focus on auth bug  ',
        },
      });
      await compressCommand.action!(ctx, '');
      expect(mockTryCompressChat).toHaveBeenCalledWith(
        expect.stringMatching(/^compress-\d+$/),
        true,
        undefined,
        'focus on auth bug',
      );
    });

    it('passes undefined when args is empty or whitespace only', async () => {
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: { raw: '/compress    ', name: 'compress', args: '    ' },
      });
      await compressCommand.action!(ctx, '');
      expect(mockTryCompressChat).toHaveBeenCalledWith(
        expect.stringMatching(/^compress-\d+$/),
        true,
        undefined,
        undefined,
      );
    });

    it('caps overlong instructions at 2000 chars', async () => {
      const long = 'x'.repeat(3000);
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: {
          raw: `/compress ${long}`,
          name: 'compress',
          args: long,
        },
      });
      await compressCommand.action!(ctx, '');
      const call = mockTryCompressChat.mock.calls[0];
      expect(call[3]).toBeDefined();
      expect((call[3] as string).length).toBe(2000);
    });

    it('surfaces an INFO notice to the user when instructions are truncated', async () => {
      const long = 'x'.repeat(3000);
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: { raw: `/compress ${long}`, name: 'compress', args: long },
      });
      await compressCommand.action!(ctx, '');
      expect(ctx.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.INFO,
          text: expect.stringContaining('truncated'),
        }),
        expect.any(Number),
      );
    });

    it('does NOT show a truncation notice when instructions fit under the cap', async () => {
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: {
          raw: '/compress short',
          name: 'compress',
          args: 'short',
        },
      });
      await compressCommand.action!(ctx, '');
      const infoCalls = (
        ctx.ui.addItem as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        (c) =>
          (c[0] as { type?: MessageType }).type === MessageType.INFO &&
          typeof (c[0] as { text?: string }).text === 'string' &&
          (c[0] as { text: string }).text.includes('truncated'),
      );
      expect(infoCalls).toHaveLength(0);
    });
  });
});
