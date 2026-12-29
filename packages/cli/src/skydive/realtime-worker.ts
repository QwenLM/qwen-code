/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveModelProtocol } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { z } from 'zod';
import {
  readBoundedBody,
  readSkydiveSettings,
  runSkydiveWorker,
} from './worker-io.js';

const model = 'qwen3.8-omni-flash-realtime';
const apiHost =
  /^[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/i;
const maxSdpBytes = 128 * 1024;
const request = z.strictObject({
  kind: z.literal('offer'),
  model: z.literal(model),
  endpoint: z.string().url().max(2048),
  sdp: z.string().min(1).max(maxSdpBytes),
});

function routesFromSettings() {
  const { settings, env } = readSkydiveSettings();
  const routes = Object.entries(settings.modelProviders ?? {}).flatMap(
    ([provider, entries]) =>
      entries.flatMap((entry) => {
        if (
          entry.id !== model ||
          entry.realtimeOnly !== true ||
          resolveModelProtocol(provider, entry, settings.providerProtocol) !==
            AuthType.USE_OPENAI ||
          !entry.baseUrl ||
          !entry.envKey ||
          env.workspaceOverlayKeys.includes(entry.envKey) ||
          !URL.canParse(entry.baseUrl)
        )
          return [];
        const url = new URL(entry.baseUrl);
        if (
          url.protocol !== 'https:' ||
          !apiHost.test(url.hostname) ||
          url.port ||
          url.pathname !== '/' ||
          url.search ||
          url.hash ||
          url.username ||
          url.password
        )
          return [];
        const key = env.effectiveEnv[entry.envKey]?.trim();
        url.pathname = '/api/v1/webrtc/realtime';
        url.searchParams.set('model', model);
        return [{ model, endpoint: url.href, key }];
      }),
  );
  return routes
    .flatMap(({ key, ...route }) =>
      key &&
      /^[\x21-\x7e]+$/.test(key) &&
      routes.filter((other) => other.endpoint === route.endpoint).length === 1
        ? [{ ...route, key }]
        : [],
    )
    .slice(0, 16);
}

function validSdp(sdp: string): boolean {
  return (
    /^v=0\r?\n/.test(sdp) &&
    /^m=audio +\d+ /m.test(sdp) &&
    /^m=video +\d+ /m.test(sdp) &&
    /^m=application +\d+ /m.test(sdp) &&
    !sdp.includes('\0') &&
    Buffer.byteLength(sdp) <= maxSdpBytes
  );
}

export function runSkydiveRealtimeWorker() {
  return runSkydiveWorker(
    maxSdpBytes * 3,
    'Live SDP exchange was unavailable.',
    async ({ receive, send, signal }) => {
      const routes = routesFromSettings();
      send({
        kind: 'routes',
        routes: routes.map(({ model, endpoint }) => ({ model, endpoint })),
      });
      const message = await receive();
      if (message === undefined) return;
      const offer = request.parse(message);
      const route = routes.find(({ endpoint }) => endpoint === offer.endpoint);
      if (!route || !validSdp(offer.sdp)) throw new Error();
      const response = await fetch(route.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        headers: {
          Authorization: `Bearer ${route.key}`,
          'Content-Type': 'application/sdp',
        },
        body: offer.sdp,
      }).catch(() => undefined);
      if (response?.status !== 200 || !response.body) {
        await response?.body?.cancel().catch(() => undefined);
        const status = response?.status;
        const reason =
          status === 401 || status === 403
            ? 'access_denied'
            : status === 429
              ? 'rate_or_quota_limit'
              : 'sdp_exchange_failed';
        send({ kind: 'rejected', reason });
        return;
      }
      const sdp = await readBoundedBody(response.body, maxSdpBytes).catch(
        () => '',
      );
      if (!validSdp(sdp)) {
        send({ kind: 'rejected', reason: 'sdp_exchange_failed' });
        return;
      }
      send({ kind: 'answer', sdp });
    },
  );
}
