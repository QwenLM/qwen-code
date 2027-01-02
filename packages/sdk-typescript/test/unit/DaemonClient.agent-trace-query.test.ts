/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/index.js';

describe('session agent trace query encoding', () => {
  it('keeps rootAgentId when URLSearchParams.prototype.size is absent', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      URLSearchParams.prototype,
      'size',
    );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () =>
        Response.json({
          v: 1,
          sessionId: 's1',
          nodes: [],
          rootAgentIds: [],
          warnings: [],
        }),
      );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    try {
      Object.defineProperty(URLSearchParams.prototype, 'size', {
        configurable: true,
        value: undefined,
      });
      await client.sessionAgentTrace('s1', { rootAgentId: 'root-1' });
      await client.sessionAgentTrace('s1');
      expect(String(fetch.mock.calls[0]?.[0])).toBe(
        'http://daemon/session/s1/agent-trace?rootAgentId=root-1',
      );
      expect(String(fetch.mock.calls[1]?.[0])).toBe(
        'http://daemon/session/s1/agent-trace',
      );
    } finally {
      if (descriptor) {
        Object.defineProperty(URLSearchParams.prototype, 'size', descriptor);
      }
    }
  });
});
