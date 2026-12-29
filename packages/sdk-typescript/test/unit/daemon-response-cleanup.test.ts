/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

function setup(status: number) {
  const cancel = vi.fn(() => {
    throw new Error('cleanup failed');
  });
  const client = new DaemonClient({
    baseUrl: 'http://daemon.local',
    fetch: async (url) =>
      String(url).endsWith('/capabilities')
        ? Response.json({
            features: [
              'turn_extension_store_lease',
              'turn_extension_lease_only',
            ],
          })
        : new Response(new ReadableStream({ cancel }), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
  });
  onTestFinished(() => client.dispose());
  return { client, cancel };
}

describe('discarded daemon responses', () => {
  it.each(['search', 'library'])(
    'preserves the %s stream framing error',
    async (endpoint) => {
      const { client, cancel } = setup(200);
      const stream =
        endpoint === 'search'
          ? client.searchSessionsStream({ q: 'x', workspaces: [] })
          : client.workspaceArtifactLibraryStream('ws');
      await expect(stream.next()).rejects.toThrow('expected text/event-stream');
      expect(cancel).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['prompt', 'promptNonBlocking'] as const)(
    'preserves the missing receipt error for %s',
    async (method) => {
      const { client, cancel } = setup(200);
      await expect(
        client[method]('s', {
          pinExtensions: true,
          expectedExtensionGeneration: 7,
          prompt: [],
        }),
      ).rejects.toThrow('Expected an extension generation admission receipt');
      expect(cancel).toHaveBeenCalledTimes(1);
    },
  );

  it('still accepts a 404 when cancelling a subscription login', async () => {
    const { client, cancel } = setup(404);
    await expect(
      client.cancelSubscriptionLogin('gone'),
    ).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
