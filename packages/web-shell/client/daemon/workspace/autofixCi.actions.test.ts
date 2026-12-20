/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions.js';

function makeActions(token?: string) {
  return createDaemonWorkspaceActions({
    getClient: () => ({}) as never,
    getWorkspaceCwd: () => '/ws',
    baseUrl: 'http://daemon:4010/prefix/',
    token,
  });
}

describe('autofix-ci workspace actions', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('routes status, probe, and config with workspace encoding, headers, and auth', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ v: 1 }) });
    const actions = makeActions('tok');

    await actions.getAutofixCiStatus!();
    await actions.getAutofixCiStatus!('w/1');
    await actions.probeAutofixCi!({ branch: 'main' });
    await actions.probeAutofixCi!({ force: true }, 'ws a');
    await actions.updateAutofixCiConfig!({ enabled: true });
    await actions.updateAutofixCiConfig!({ enabled: false }, 'ws/b');

    expect(
      fetchMock.mock.calls.map(([u, init]) => [
        u,
        (init as RequestInit).method ?? 'GET',
      ]),
    ).toEqual([
      ['http://daemon:4010/prefix/autofix-ci/status', 'GET'],
      ['http://daemon:4010/prefix/workspaces/w%2F1/autofix-ci/status', 'GET'],
      ['http://daemon:4010/prefix/autofix-ci/probe', 'POST'],
      ['http://daemon:4010/prefix/workspaces/ws%20a/autofix-ci/probe', 'POST'],
      ['http://daemon:4010/prefix/autofix-ci/config', 'PUT'],
      ['http://daemon:4010/prefix/workspaces/ws%2Fb/autofix-ci/config', 'PUT'],
    ]);
    for (const [i, [, init]] of fetchMock.mock.calls.entries()) {
      const headers = new Headers((init as RequestInit).headers);
      expect(headers.get('authorization')).toBe('Bearer tok');
      if (i >= 2) expect(headers.get('content-type')).toBe('application/json');
    }
  });

  it('propagates daemon error text and status on non-ok responses', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: 'workspace is draining' }),
    });
    const actions = makeActions();
    await expect(actions.getAutofixCiStatus!()).rejects.toThrow(/draining/);
    await expect(actions.probeAutofixCi!({})).rejects.toThrow(/draining/);
    await expect(
      actions.updateAutofixCiConfig!({ enabled: true }),
    ).rejects.toThrow(/draining/);
  });
});
