/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createSessionRewindController,
  type SessionRewindHost,
} from './session-rewind.js';

function makeHost(
  overrides: Partial<SessionRewindHost> = {},
): SessionRewindHost {
  return {
    isLive: () => true,
    hasActivePrompt: () => false,
    isTurnRunning: () => false,
    getLiveMessages: () => [
      {
        type: 'user',
        uuid: 'prompt-0',
        message: { role: 'user', content: 'first prompt' },
      },
      {
        type: 'assistant',
        uuid: 'asst-0',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      },
      {
        type: 'user',
        uuid: 'prompt-1',
        message: { role: 'user', content: 'second prompt' },
      },
    ],
    getRewindSnapshots: () => [
      { messageId: 'prompt-0' },
      { messageId: 'prompt-1' },
    ],
    rewind: vi.fn(async () => ({
      status: 'success',
      filesChanged: ['src/app.ts'],
      failedFiles: [],
    })),
    ...overrides,
  };
}

function getHandler(host: SessionRewindHost) {
  const controller = createSessionRewindController(host);
  const map = new Map(controller.handlers());
  return {
    controller,
    rewind: map.get(SERVE_CONTROL_EXT_METHODS.sessionRewind)!,
  };
}

describe('session-rewind ext handler', () => {
  it('rewinds both conversation and files by promptId by default and omits historyBeforeRewind', async () => {
    const rewindFn = vi.fn(async () => ({
      status: 'success',
      filesChanged: ['a.ts', 'b.ts'],
      failedFiles: [],
    }));
    const { rewind } = getHandler(makeHost({ rewind: rewindFn }));

    const result = await rewind({
      sessionId: 'sess-1',
      promptId: 'prompt-1',
    });

    expect(rewindFn).toHaveBeenCalledWith('sess-1', {
      userMessageId: 'prompt-1',
      scope: 'both',
    });
    expect(result).toEqual({
      success: true,
      targetTurnIndex: 1,
      filesChanged: ['a.ts', 'b.ts'],
      filesFailed: [],
    });
    expect('historyBeforeRewind' in result).toBe(false);
  });

  it('uses scope=conversation when rewindFiles is false', async () => {
    const rewindFn = vi.fn(async () => ({
      status: 'success',
    }));
    const { rewind } = getHandler(makeHost({ rewind: rewindFn }));

    const result = await rewind({
      sessionId: 'sess-1',
      promptId: 'prompt-0',
      rewindFiles: false,
    });

    expect(rewindFn).toHaveBeenCalledWith('sess-1', {
      userMessageId: 'prompt-0',
      scope: 'conversation',
    });
    expect(result).toEqual({
      success: true,
      targetTurnIndex: 0,
      filesChanged: [],
      filesFailed: [],
    });
  });

  it('resolves userMessageId from targetTurnIndex when promptId is omitted', async () => {
    const rewindFn = vi.fn(async () => ({
      status: 'success',
      filesChanged: [],
      failedFiles: [],
    }));
    const { rewind } = getHandler(makeHost({ rewind: rewindFn }));

    const result = await rewind({
      sessionId: 'sess-1',
      targetTurnIndex: 1,
    });

    expect(rewindFn).toHaveBeenCalledWith('sess-1', {
      userMessageId: 'prompt-1',
      scope: 'both',
    });
    expect(result).toMatchObject({
      success: true,
      targetTurnIndex: 1,
    });
  });

  it('maps partial file failures into string[] filesFailed', async () => {
    const { rewind } = getHandler(
      makeHost({
        rewind: vi.fn(async () => ({
          status: 'partial',
          filesChanged: ['ok.ts'],
          failedFiles: [
            { path: 'locked.ts', error: 'EACCES' },
            { path: 'missing.ts', error: '' },
          ],
          error: '2 file(s) could not be restored.',
        })),
      }),
    );

    const result = await rewind({
      sessionId: 'sess-1',
      promptId: 'prompt-0',
    });

    expect(result).toEqual({
      success: true,
      targetTurnIndex: 0,
      filesChanged: ['ok.ts'],
      filesFailed: ['locked.ts: EACCES', 'missing.ts'],
    });
  });

  it('falls back to result.error in filesFailed when partial has no failedFiles list', async () => {
    const { rewind } = getHandler(
      makeHost({
        rewind: vi.fn(async () => ({
          status: 'partial',
          filesChanged: [],
          failedFiles: [],
          error: 'Conversation was rewound, but file restoration failed: boom',
        })),
      }),
    );

    const result = await rewind({
      sessionId: 'sess-1',
      promptId: 'prompt-0',
    });

    expect(result).toEqual({
      success: true,
      targetTurnIndex: 0,
      filesChanged: [],
      filesFailed: [
        'Conversation was rewound, but file restoration failed: boom',
      ],
    });
  });

  it('rejects with session_busy when a prompt or turn is running', async () => {
    const { rewind } = getHandler(makeHost({ hasActivePrompt: () => true }));

    await expect(
      rewind({ sessionId: 'sess-1', promptId: 'prompt-0' }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });
  });

  it('maps rejected rewind results to session_busy or invalid_rewind_target', async () => {
    const { rewind: rewindBusy } = getHandler(
      makeHost({
        rewind: vi.fn(async () => ({
          status: 'rejected',
          error:
            'Conversation rewind requires an idle session with no queued input.',
        })),
      }),
    );
    await expect(
      rewindBusy({ sessionId: 'sess-1', promptId: 'prompt-0' }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });

    const { rewind: rewindInvalid } = getHandler(
      makeHost({
        rewind: vi.fn(async () => ({
          status: 'rejected',
          error: 'No file checkpoint found for user message unknown.',
        })),
      }),
    );
    await expect(
      rewindInvalid({ sessionId: 'sess-1', promptId: 'unknown' }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_rewind_target' },
    });
  });

  it('rejects invalid inputs cleanly', async () => {
    const { rewind } = getHandler(makeHost());

    await expect(rewind({ promptId: 'prompt-0' })).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      rewind({ sessionId: 'sess-1', promptId: '' }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_rewind_target' },
    });
    await expect(
      rewind({ sessionId: 'sess-1', targetTurnIndex: 99 }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_rewind_target' },
    });
    await expect(
      rewind({ sessionId: 'sess-1', promptId: 'prompt-0', rewindFiles: 'yes' }),
    ).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('serializes concurrent rewinds on the same session', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const rewindFn = vi.fn(
      async (_sid: string, req: { userMessageId: string }) => {
        order.push(`start:${req.userMessageId}`);
        if (req.userMessageId === 'prompt-0') {
          await firstGate;
        }
        order.push(`end:${req.userMessageId}`);
        return { status: 'success', filesChanged: [], failedFiles: [] };
      },
    );
    const { rewind } = getHandler(makeHost({ rewind: rewindFn }));

    const p1 = rewind({ sessionId: 'sess-1', promptId: 'prompt-0' });
    const p2 = rewind({ sessionId: 'sess-1', promptId: 'prompt-1' });
    await Promise.resolve();
    releaseFirst();
    await Promise.all([p1, p2]);

    expect(order).toEqual([
      'start:prompt-0',
      'end:prompt-0',
      'start:prompt-1',
      'end:prompt-1',
    ]);
  });
});
