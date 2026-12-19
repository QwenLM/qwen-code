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

  it('routes status unqualified and workspace-qualified without a dead branch query', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ v: 1 }) });
    const actions = makeActions('tok');

    await actions.getAutofixCiStatus!();
    await actions.getAutofixCiStatus!('w/1');

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      'http://daemon:4010/prefix/autofix-ci/status',
      'http://daemon:4010/prefix/workspaces/w%2F1/autofix-ci/status',
    ]);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok');
  });

  it('routes probe and config with JSON content-type, encoding workspace ids, and auth', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ v: 1 }) });
    const actions = makeActions('tok');

    await actions.probeAutofixCi!({ branch: 'main' });
    await actions.probeAutofixCi!({ force: true }, 'ws a');
    await actions.updateAutofixCiConfig!({ enabled: true });
    await actions.updateAutofixCiConfig!({ enabled: false }, 'ws/b');

    expect(
      fetchMock.mock.calls.map((call) => [
        call[0],
        (call[1] as RequestInit).method,
      ]),
    ).toEqual([
      ['http://daemon:4010/prefix/autofix-ci/probe', 'POST'],
      ['http://daemon:4010/prefix/workspaces/ws%20a/autofix-ci/probe', 'POST'],
      ['http://daemon:4010/prefix/autofix-ci/config', 'PUT'],
      ['http://daemon:4010/prefix/workspaces/ws%2Fb/autofix-ci/config', 'PUT'],
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      const headers = new Headers((init as RequestInit).headers);
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('authorization')).toBe('Bearer tok');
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
