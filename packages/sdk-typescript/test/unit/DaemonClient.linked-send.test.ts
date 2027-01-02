/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { isSubSessionSendPreflightRefusal } from '../../src/daemon/DaemonHttpError.js';

describe('sendToSubSession with a Managed target', () => {
  const feature = 'session_sub_session_send_managed';
  const request = {
    prompt: 'look',
    workspace: ' managed:ws ',
    managedSubSessionBinding: 'here',
    targetSessionId: 'kid',
  };
  it.each([
    'managed:',
    'managed:../docs',
    'managed:two words',
    `managed:${'a'.repeat(129)}`,
  ])('rejects %s before dispatch', async (workspace) => {
    const fetch = vi.fn();
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.sendToSubSession('parent', { ...request, workspace }),
    ).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rechecks the instance even after a successful follow-up', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          features: [feature],
          managedSubSessionBinding: 'here',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ sessionId: 'kid' }, { status: 202 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          features: [feature],
          managedSubSessionBinding: 'other',
        }),
      );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    expect(client.supportsManagedSubSessionSend).toBe(true);
    await client.sendToSubSession('parent', request);
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual(request);
    await expect(client.sendToSubSession('parent', request)).rejects.toThrow(
      'binding',
    );
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://daemon/capabilities',
      'http://daemon/session/parent/sub-sessions',
      'http://daemon/capabilities',
    ]);
  });
  it('rejects old servers despite a positive snapshot and never retries locally', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        features: [
          'session_sub_session_send',
          'session_sub_session_send_daemon',
        ],
      }),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      initialCapabilities: {
        v: 1,
        mode: 'http-bridge',
        features: [feature],
        modelServices: [],
      },
    });
    await expect(
      client.sendToSubSession('parent', {
        prompt: 'run',
        workspace: 'managed:ws',
      }),
    ).rejects.toMatchObject({
      name: 'DaemonCapabilityMissingError',
      capability: feature,
    });
    await expect(
      client.sendToSubSession('parent', { ...request, daemon: 'peer' }),
    ).rejects.toThrow(TypeError);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      'http://daemon/capabilities',
      expect.anything(),
    );
  });
});

describe('sendToSubSession on a linked daemon', () => {
  const baseUrl = 'http://daemon';
  const feature = 'session_sub_session_send_daemon';

  it.each([undefined, 'kid'])(
    'checks support and returns the binding for targetSessionId %s',
    async (targetSessionId) => {
      const binding = {
        sessionId: 'kid',
        taskId: targetSessionId ? 'kid:next' : 'kid',
        daemonLink: 'peer',
        workspaceCwd: '/work/b',
        workspaceId: 'backend',
        workspaceGeneration: 'generation-b',
      };
      const fetch = vi.fn(
        async (url: RequestInfo | URL, _init?: RequestInit) =>
          String(url).endsWith('/capabilities')
            ? Response.json({ features: [feature] })
            : Response.json(binding, { status: 202 }),
      );
      const client = new DaemonClient({ baseUrl, fetch });
      expect(client.supportsLinkedSubSessionSend).toBe(true);
      const request = {
        daemon: 'peer',
        workspace: 'backend',
        prompt: 'look',
        ...(targetSessionId ? { targetSessionId } : {}),
      };
      await expect(client.sendToSubSession('main-1', request)).resolves.toEqual(
        binding,
      );
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        'http://daemon/capabilities',
        'http://daemon/session/main-1/sub-sessions',
      ]);
      expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual(
        request,
      );
    },
  );

  it('refuses a linked send when only a cached snapshot supports it', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ features: ['session_sub_session_send'] }),
    );
    const client = new DaemonClient({
      baseUrl,
      fetch,
      initialCapabilities: {
        v: 1,
        mode: 'http-bridge',
        features: [feature],
        modelServices: [],
      },
    });
    await expect(
      client.sendToSubSession('main-1', {
        daemon: 'peer',
        workspace: '/work/b',
        prompt: 'look',
      }),
    ).rejects.toMatchObject({
      name: 'DaemonCapabilityMissingError',
      capability: feature,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      'http://daemon/capabilities',
      expect.anything(),
    );
  });

  it.each([
    { daemon: ' ', workspace: '/work/b' },
    { daemon: 'peer' },
    { daemon: 'peer', workspace: ' ' },
  ])('rejects an incomplete target %o before sending', async (target) => {
    const fetch = vi.fn(async () => Response.json({}));
    const client = new DaemonClient({ baseUrl, fetch });
    await expect(
      client.sendToSubSession('main-1', { ...target, prompt: 'look' }),
    ).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('marks preflight failures but not POST failures', async () => {
    const invalid = new DaemonClient({
      baseUrl,
      fetch: vi.fn(),
    });
    const invalidError = await invalid
      .sendToSubSession('main-1', {
        prompt: 'look',
        workspace: 'managed:bad space',
      })
      .catch((error: unknown) => error);
    expect(invalidError).toBeInstanceOf(TypeError);
    expect(isSubSessionSendPreflightRefusal(invalidError)).toBe(true);

    const preflightDown = new DaemonClient({
      baseUrl,
      fetch: vi.fn(async () => {
        throw new TypeError('preflight offline');
      }),
    });
    const preflightError = await preflightDown
      .sendToSubSession('main-1', {
        daemon: 'peer',
        workspace: '/work/b',
        prompt: 'look',
      })
      .catch((error: unknown) => error);
    expect(isSubSessionSendPreflightRefusal(preflightError)).toBe(true);

    const bindingChanged = new DaemonClient({
      baseUrl,
      fetch: vi.fn(async () =>
        Response.json({
          features: ['session_sub_session_send_managed'],
          managedSubSessionBinding: 'other',
        }),
      ),
    });
    const bindingError = await bindingChanged
      .sendToSubSession('main-1', {
        prompt: 'look',
        workspace: 'managed:ws',
        managedSubSessionBinding: 'here',
      })
      .catch((error: unknown) => error);
    expect(bindingError).toBeInstanceOf(Error);
    expect((bindingError as Error).message).toContain('binding');
    expect(isSubSessionSendPreflightRefusal(bindingError)).toBe(true);

    const lostPost = new DaemonClient({
      baseUrl,
      fetch: vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ features: ['session_sub_session_send_daemon'] }),
        )
        .mockRejectedValueOnce(new TypeError('lost response')),
    });
    const lostError = await lostPost
      .sendToSubSession('main-1', {
        daemon: 'peer',
        workspace: '/work/b',
        prompt: 'look',
      })
      .catch((error: unknown) => error);
    expect(lostError).toBeInstanceOf(TypeError);
    expect(isSubSessionSendPreflightRefusal(lostError)).toBe(false);

    const nonStringWorkspace = await new DaemonClient({
      baseUrl,
      fetch: vi.fn(),
    })
      .sendToSubSession('main-1', {
        daemon: 'peer',
        workspace: 7 as unknown as string,
        prompt: 'look',
      })
      .catch((error: unknown) => error);
    expect(nonStringWorkspace).toBeInstanceOf(TypeError);
    expect(isSubSessionSendPreflightRefusal(nonStringWorkspace)).toBe(true);
  });
});
