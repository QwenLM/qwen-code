/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
  MAX_CHANNEL_DELIVERY_TEXT_LENGTH,
  ChannelDeliveryError,
  createChannelDeliveryMessage,
  isChannelDeliveryError,
  isChannelDeliveryMessage,
  isChannelDeliveryResultMessage,
} from './channel-delivery-ipc.js';

const request = {
  deliveryId: 'delivery-1',
  channelName: 'dingtalk-main',
  target: { type: 'chat' as const, id: 'group-1' },
  text: 'inspection result',
};

describe('channel delivery IPC', () => {
  it('creates a bounded request message', () => {
    const before = Date.now();
    const message = createChannelDeliveryMessage(request);

    expect(message).toMatchObject({ type: 'channel_delivery', request });
    expect(message.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(message.expiresAt).toBeGreaterThanOrEqual(
      before + CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
    );
    expect(message.expiresAt).toBeLessThanOrEqual(
      Date.now() + CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
    );
    expect(isChannelDeliveryMessage(message)).toBe(true);
  });

  it('accepts strictly increasing reply offsets inside the text', () => {
    const combined = {
      ...request,
      text: 'progress\n\nreport\n\ndone',
      replyStarts: [10, 18],
    };
    expect(
      isChannelDeliveryMessage(createChannelDeliveryMessage(combined)),
    ).toBe(true);
    expect(
      isChannelDeliveryMessage(
        createChannelDeliveryMessage({
          ...combined,
          replyStarts: [18, 10],
        }),
      ),
    ).toBe(false);
    expect(
      isChannelDeliveryMessage(
        createChannelDeliveryMessage({
          ...combined,
          replyStarts: [10, combined.text.length],
        }),
      ),
    ).toBe(false);
  });

  it.each([
    null,
    {},
    { type: 'channel_delivery', id: '', expiresAt: 1, request },
    {
      type: 'channel_delivery',
      id: 'ipc-1',
      expiresAt: Number.POSITIVE_INFINITY,
      request,
    },
    {
      type: 'channel_delivery',
      id: 'ipc-1',
      expiresAt: 1,
      request: { ...request, text: '   ' },
    },
    {
      type: 'channel_delivery',
      id: 'ipc-1',
      expiresAt: 1,
      request: {
        ...request,
        target: { ...request.target, threadId: 'thread-1' },
      },
    },
    {
      type: 'channel_delivery',
      id: 'ipc-1',
      expiresAt: 1,
      request: {
        ...request,
        text: 'x'.repeat(MAX_CHANNEL_DELIVERY_TEXT_LENGTH + 1),
      },
    },
  ])('rejects malformed request messages %#', (message) => {
    expect(isChannelDeliveryMessage(message)).toBe(false);
  });

  it('accepts success and typed failure results', () => {
    expect(
      isChannelDeliveryResultMessage({
        type: 'channel_delivery_result',
        id: 'ipc-1',
        ok: true,
      }),
    ).toBe(true);
    expect(
      isChannelDeliveryResultMessage({
        type: 'channel_delivery_result',
        id: 'ipc-1',
        ok: false,
        code: 'channel_delivery_rejected',
        error: 'Recipient rejected.',
      }),
    ).toBe(true);
    expect(
      isChannelDeliveryResultMessage({
        type: 'channel_delivery_result',
        id: 'ipc-1',
        ok: false,
        code: 'unknown',
        error: 'nope',
      }),
    ).toBe(false);
  });

  it('recognizes public delivery errors across module instances', () => {
    expect(
      isChannelDeliveryError(
        new ChannelDeliveryError(
          'channel_delivery_failed',
          'Platform send failed.',
        ),
      ),
    ).toBe(true);
    expect(
      isChannelDeliveryError({
        code: 'channel_worker_unavailable',
        message: 'Worker stopped.',
      }),
    ).toBe(true);
    expect(isChannelDeliveryError({ code: 'unknown', message: 'nope' })).toBe(
      false,
    );
  });
});
