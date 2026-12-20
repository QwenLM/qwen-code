/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import {
  jsonResponse,
  recordingFetch,
} from './daemon-standalone-test-helpers.js';

describe('setSessionModel', () => {
  it('keeps the requested scope and client identity across capability negotiation', async () => {
    const { fetch, calls } = recordingFetch(({ url }) =>
      jsonResponse(
        200,
        url.endsWith('/capabilities')
          ? { v: 1, features: ['session_set_model_transient'] }
          : {},
      ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const options = { clientId: 'client-1', persistDefault: false };
    const pending = client.setSessionModel('s-1', 'qwen3-coder', options);
    options.persistDefault = true;
    options.clientId = 'client-2';
    await pending;
    expect(calls.map((call) => call.url)).toEqual([
      'http://daemon/capabilities',
      'http://daemon/session/s-1/model',
    ]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      modelId: 'qwen3-coder',
      persistDefault: false,
    });
    expect(calls[1]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  it('rejects unsupported transient switches without a mutation', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { v: 1, features: ['session_set_model'] }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.setSessionModel('s-1', 'qwen3-coder', {
        persistDefault: false,
      }),
    ).rejects.toMatchObject({ capability: 'session_set_model_transient' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://daemon/capabilities');
  });

  it('does not preflight an explicit default-persisting switch', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.setSessionModel('s-1', 'qwen3-coder', {
      persistDefault: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://daemon/session/s-1/model');
  });

  it.each([undefined, true, false])(
    'rejects mixed arguments before any request (object persistDefault %s)',
    async (persistDefault) => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      await expect(
        client.setSessionModel(
          's-1',
          'qwen3-coder',
          { clientId: 'client-1', persistDefault },
          { persistDefault: false },
        ),
      ).rejects.toThrow(TypeError);
      expect(calls).toHaveLength(0);
    },
  );

  it('keeps the positional switch guard and client identity without preflight', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await client.setSessionModel('s-1', 'qwen3-coder', 'client-1', {
      persistDefault: false,
      modelSwitchGuard: 'guard-token',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      modelId: 'qwen3-coder',
      _meta: {
        'qwen.session.modelPersistDefault': false,
        qwenModelSwitchGuard: 'guard-token',
      },
    });
  });
});
