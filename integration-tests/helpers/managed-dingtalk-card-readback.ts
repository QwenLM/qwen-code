/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { managedCardOutTrackId } from '../../packages/channels/dingtalk/src/managed-dingtalk-adapter.js';
import { isLoopbackBind } from '../../packages/cli/src/serve/loopback-binds.js';
import { signedManagedHeaders } from '../../packages/cli/src/serve/managed-local-web.js';
import { channelDeliveryId } from '../../packages/core/src/managed-runtime/managed-channel-operations.js';

type Page<T> = {
  object: string;
  data: T[];
  has_more: boolean;
  next_cursor?: string;
};

type Channel = {
  id: string;
  platform: string;
  state: string;
  routes: {
    platform_event_id: string;
    state: string;
    input_id?: string;
  }[];
};

type Delivery = {
  object: string;
  id: string;
  channel_id: string;
  state: string;
  segments: {
    ordinal: number;
    segment_id: string;
    provider_receipt?: string;
  }[];
};

async function main(): Promise<void> {
  const [mode, eventId, extra] = process.argv.slice(2);
  assert(
    extra === undefined &&
      ((mode === '--baseline' && eventId === undefined) ||
        (mode === '--wait' && eventId && /^dingtalk:.+$/.test(eventId))),
    'Usage: managed-dingtalk-card-readback.ts --baseline | --wait dingtalk:<event-id>',
  );
  const origin = process.env['SMOKE_PUBLIC_URL'];
  const channelId = process.env['SMOKE_CHANNEL_ID'];
  const tenantId = process.env['SMOKE_TENANT'];
  const actorId = process.env['SMOKE_ACTOR'];
  const signingKey = process.env['SMOKE_PUBLIC_SIGNING_KEY'];
  const actorHeader = process.env['QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER'];
  assert(
    origin && tenantId && actorId,
    'Set SMOKE_PUBLIC_URL, SMOKE_TENANT and SMOKE_ACTOR',
  );
  assert(
    channelId && /^h5e-smoke-[a-z0-9]{8,32}$/.test(channelId),
    'Set SMOKE_CHANNEL_ID to the fixture channel ID',
  );
  assert(
    Boolean(signingKey) !== Boolean(actorHeader),
    'Set either SMOKE_PUBLIC_SIGNING_KEY or QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER',
  );

  const url = new URL(origin);
  const loopback = isLoopbackBind(url.hostname);
  assert(
    (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash,
    'Use an HTTPS origin or a loopback HTTP origin',
  );
  if (actorHeader) {
    assert(
      loopback && actorHeader.toLowerCase() !== 'x-qwen-tenant-id',
      'Trusted actor mode requires loopback and a distinct actor header',
    );
  }

  const deadline = performance.now() + 180_000;
  function remainingMs() {
    const remaining = Math.ceil(deadline - performance.now());
    assert(remaining > 0, 'Timed out waiting for smoke evidence');
    return remaining;
  }

  const read = async <T>(
    path: string,
    allowMissingDelivery = false,
  ): Promise<T | undefined> => {
    const headers = { 'X-Qwen-Tenant-Id': tenantId };
    if (signingKey) {
      Object.assign(
        headers,
        signedManagedHeaders({
          method: 'GET',
          path,
          body: Buffer.alloc(0),
          signingKey,
          tenantId,
          actorId,
        }),
      );
    } else {
      assert(actorHeader);
      Object.assign(headers, { [actorHeader]: actorId });
    }
    const response = await fetch(new URL(path, url), {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(5_000, remainingMs())),
    });
    if (allowMissingDelivery && response.status === 404) {
      const body = (await response.json().catch((error: unknown) => {
        if (!(error instanceof SyntaxError)) throw error;
        return undefined;
      })) as { error?: { code?: string } } | undefined;
      if (body?.error?.code === 'delivery_not_found') return undefined;
    }
    if (!response.ok) {
      if (!response.bodyUsed) await response.body?.cancel();
      throw new Error(`Managed public read returned HTTP ${response.status}`);
    }
    return (await response.json().catch((error: unknown) => {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Error('Managed public read returned invalid JSON');
    })) as T;
  };

  async function readChannel(): Promise<Channel> {
    const query = new URLSearchParams({ limit: '100' });
    for (;;) {
      const page = await read<Page<Channel>>(`/v1/agent-channels?${query}`);
      assert(
        page?.object === 'list' && Array.isArray(page.data),
        'Expected a channel list',
      );
      const channel = page.data.find((entry) => entry.id === channelId);
      if (channel) {
        assert(
          channel.platform === 'dingtalk' &&
            channel.state === 'connected' &&
            Array.isArray(channel.routes),
          'Expected a connected DingTalk channel',
        );
        return channel;
      }
      assert(
        page.has_more === true &&
          typeof page.next_cursor === 'string' &&
          page.next_cursor.length > 0 &&
          page.next_cursor !== query.get('cursor'),
        'Smoke channel missing or unreadable',
      );
      query.set('cursor', page.next_cursor);
    }
  }

  const deliveries = `/v1/agent-channels/${channelId}/deliveries`;
  if (mode === '--baseline') {
    assert(
      (await readChannel()).routes.length === 0,
      'Smoke channel already has routes',
    );
    const page = await read<Page<unknown>>(`${deliveries}?limit=2`);
    assert(
      page?.object === 'list' &&
        page.has_more === false &&
        Array.isArray(page.data) &&
        page.data.length === 0,
      'Expected an empty delivery list',
    );
    console.log(JSON.stringify({ routes: 0, deliveries: 0 }));
    return;
  }

  let deliveryId: string;
  for (;;) {
    const { routes } = await readChannel();
    const [route] = routes;
    assert(
      routes.length <= 1 && (!route || route.platform_event_id === eventId),
      'Smoke channel has an unrelated or extra route',
    );
    if (route?.state === 'admitted') {
      assert(
        typeof route.input_id === 'string' && route.input_id.length > 0,
        'Admitted route missing its input ID',
      );
      deliveryId = channelDeliveryId(route.input_id);
      break;
    }
    assert(!route || route.state === 'staged', 'Unexpected route state');
    await delay(Math.min(1_000, remainingMs()));
  }

  const deliveryPath = `${deliveries}/${encodeURIComponent(deliveryId)}`;
  const trackId = managedCardOutTrackId(deliveryId);
  for (;;) {
    const delivery = await read<Delivery>(deliveryPath, true);
    if (delivery !== undefined) {
      assert(
        delivery?.object === 'agent.channel.delivery' &&
          delivery.id === deliveryId &&
          delivery.channel_id === channelId,
        'Unexpected delivery identity',
      );
      if (delivery.state === 'delivered') {
        assert(
          Array.isArray(delivery.segments) &&
            delivery.segments.length === 2 &&
            delivery.segments.every(
              (segment, ordinal) =>
                segment.ordinal === ordinal &&
                segment.segment_id === `${deliveryId}:${ordinal}` &&
                segment.provider_receipt === trackId,
            ),
          'Expected two ordered receipts for the same card',
        );
        console.log(
          JSON.stringify({
            state: 'delivered',
            deliveryId,
            trackId,
            ordinals: [0, 1],
          }),
        );
        return;
      }
      if (['unknown', 'rejected', 'cancelled'].includes(delivery.state)) {
        throw new Error(`Delivery settled as ${delivery.state}`);
      }
      assert(
        ['planned', 'sending', 'partial'].includes(delivery.state),
        'Unexpected delivery state',
      );
    }
    await delay(Math.min(1_000, remainingMs()));
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
