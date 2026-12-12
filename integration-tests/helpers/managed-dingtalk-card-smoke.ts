/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { MANAGED_CARD_CONTENT_LIMIT } from '../../packages/channels/dingtalk/src/managed-dingtalk-adapter.js';
import {
  MANAGED_CHANNEL_LIMITS,
  planChannelSegments,
} from '../../packages/core/src/managed-runtime/managed-channel-operations.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';

const [runId, mode, extra] = process.argv.slice(2);
assert(
  runId &&
    /^[a-z0-9]{8,32}$/.test(runId) &&
    (mode === undefined || mode === '--check') &&
    extra === undefined,
  'Usage: node --import tsx integration-tests/helpers/managed-dingtalk-card-smoke.ts <8–32 lowercase alphanumeric characters> [--check]',
);

const channelId = `h5e-smoke-${runId}`;
const dmText = `H5E SMOKE ${runId}`;
const createMarker = `H5E CREATE ${runId}`;
const editMarker = `H5E EDIT ${runId}`;
const reply = `${createMarker}\n\n${'卡'.repeat(350)}\n\n${editMarker} ${'卡'.repeat(16_100)}`;
const segments = planChannelSegments(reply);
assert.equal(segments.length, 2, 'Expected two planned segments');
assert.equal(segments.join(''), reply, 'Expected lossless planning');
const [first, second] = segments;
assert(first?.startsWith(createMarker) && !first.includes(editMarker));
assert(second?.startsWith(editMarker) && !second.includes(createMarker));
const segmentBytes = segments.map((segment) => Buffer.byteLength(segment));
assert(
  segmentBytes.every(
    (bytes) => bytes <= MANAGED_CHANNEL_LIMITS.maxSegmentBytes,
  ),
);
assert(
  reply.length <= MANAGED_CARD_CONTENT_LIMIT,
  'Reply exceeds the card bound',
);

const summary = {
  channelId,
  dmText,
  createMarker,
  editMarker,
  segmentBytes,
  cardUnits: reply.length,
};
if (mode === '--check') {
  console.log(JSON.stringify(summary));
} else {
  const channelMessage = new RegExp(
    [
      '^<channel-message>',
      `<channel>${channelId}</channel>`,
      '<sender>[^<\\n]+</sender>',
      '<platform-event-id>(dingtalk:[^<\\n]+)</platform-event-id>',
      `<text>${dmText}</text>`,
      '</channel-message>$',
    ].join('\\n'),
    'gm',
  );
  let matchedEvent: string | undefined;
  const server = await startFakeOpenAIServer(({ body }) => {
    const messages = body['messages'] as {
      role?: unknown;
      content?: unknown;
    }[];
    const content = Array.isArray(messages)
      ? messages.findLast((message) => message?.role === 'user')?.content
      : undefined;
    const parts: { type?: unknown; text?: unknown }[] = Array.isArray(content)
      ? content
      : [];
    const texts =
      typeof content === 'string'
        ? [content]
        : parts.flatMap((part) =>
            part?.type === 'text' && typeof part.text === 'string'
              ? [part.text]
              : [],
          );
    const matches = texts.flatMap((text) => [...text.matchAll(channelMessage)]);
    const event = matches[0]?.[1];
    if (matches.length !== 1 || !event) {
      const reason =
        'Expected exactly one DingTalk smoke envelope matching the configured channel and DM text';
      console.error(reason);
      throw new Error(reason);
    }
    if (matchedEvent !== undefined && event !== matchedEvent) {
      const reason =
        'This DingTalk smoke fixture already matched a different event';
      console.error(reason);
      throw new Error(reason);
    }
    if (matchedEvent === undefined) {
      matchedEvent = event;
      // Decode the four entities emitted by channelInputText for comparison with the public route.
      const platformEventId = event
        .replaceAll('&quot;', '"')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&');
      console.log(JSON.stringify({ platformEventId }));
    }
    return { content: reply };
  });
  console.log(JSON.stringify({ ...summary, baseUrl: server.baseUrl }));
}
