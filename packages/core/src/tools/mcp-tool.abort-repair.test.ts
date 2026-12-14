/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MCPServerStatus,
  markMCPConnectionTeardownIntent,
  markMCPServerTeardownIntent,
  recordMCPConnectionStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';
import type { McpDirectClient } from './mcp-tool.js';
import { ToolErrorType } from './tool-error.js';
import {
  abortError,
  abortingClient,
  coded,
  exec,
  mkTool,
  okClient,
  registry,
  serverName,
} from './mcp-tool.repair.test-helper.js';

describe('DiscoveredMCPTool abort repair', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    removeMCPServerStatus(serverName);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // A cancelled call must not be replayed, but the connection it tore down
  // is still repairable: otherwise every later MCP call in a session that
  // survives the cancel inherits the dead transport (issue #12160). The
  // transport reports the teardown one round trip AFTER the local abort
  // rejection, so the repair has to hang off the status transition rather
  // than a read inside the abort catch.
  it.each([false, true])(
    'repairs the connection the abort tore down (guarded: %s)',
    async (guarded) => {
      const retryClient = okClient();
      const { config, discoverToolsForServer } = registry({
        ensured: mkTool({ client: retryClient }),
        extra: {
          getToolInvocationGuard: () => (guarded ? vi.fn() : undefined),
        },
      });
      const abortController = new AbortController();
      const client = abortingClient(abortController, abortError());
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const executePromise = exec(
        mkTool({ config, client }),
        'test',
        abortController.signal,
      );
      abortController.abort();

      await expect(executePromise).rejects.toThrow('Tool call aborted');

      // Nothing reconnected while the status still claimed CONNECTED.
      expect(client.callTool).toHaveBeenCalledTimes(1);
      expect(discoverToolsForServer).not.toHaveBeenCalled();

      // The transport dies after the cancel, as it does on the wire.
      updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
      await vi.waitFor(() => {
        expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
      });
      expect(client.callTool).toHaveBeenCalledTimes(1);
      expect(retryClient.callTool).not.toHaveBeenCalled();
    },
  );

  it('arms the abort repair against the generation the call started in', async () => {
    // The abort arm reaches `repairConnectionOnDisconnectAfterAbort` before
    // the connection has restarted, but the helper used to read the live
    // generation when it ran. An abort whose reject lands after a reconnect
    // would then file its listener against g2 and repair a drop that
    // belongs to g1. Capture-at-start keeps the two apart.
    const { config, discoverToolsForServer } = registry({
      ensured: mkTool({ client: okClient() }),
    });
    const abortController = new AbortController();
    const client = abortingClient(abortController, abortError());
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const executePromise = exec(
      mkTool({ config, client }),
      'test',
      abortController.signal,
    );

    // g1 is stopped while the call is in flight, then the same client
    // reconnects as g2 before the abort rejection is handled.
    markMCPConnectionTeardownIntent(client);
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    abortController.abort();
    await expect(executePromise).rejects.toThrow('Tool call aborted');

    // g1's transport reports its teardown only now. It belongs to the
    // stopped generation, so nothing may reconnect.
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(client.callTool).toHaveBeenCalledTimes(1);
  });

  it('does not repair a stale abort once the connection restarted without it', async () => {
    // The restart reuses the connection marker, so the marker cannot tell the
    // generation that was stopped from the one that replaced it. A pending
    // abort from the stopped generation must stay dead even after the fresh
    // generation is live and repairable.
    const { config, discoverToolsForServer } = registry({
      ensured: mkTool({ client: okClient() }),
    });
    const abortController = new AbortController();
    const client = abortingClient(abortController, abortError());
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const executePromise = exec(
      mkTool({ config, client }),
      'test',
      abortController.signal,
    );
    abortController.abort();
    await expect(executePromise).rejects.toThrow('Tool call aborted');

    // Operator stops g1 and restarts onto the same client as g2.
    markMCPConnectionTeardownIntent(client);
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);

    // g1's transport reports its teardown only now, one round trip late.
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    // Nothing reconnects: the drop belongs to the generation the owner
    // stopped, not to the live one.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(client.callTool).toHaveBeenCalledTimes(1);
  });

  it('repairs an App call the abort tore down once the server reports it', async () => {
    // The App branch classifies the abort before `handleReconnectOnError`
    // is reached, so the arm has to be explicit there too; without it an
    // aborted App call keeps the dead transport for the health monitor's
    // budget while every other App error class gets repaired.
    const retryClient = okClient();
    const { config, discoverToolsForServer } = registry({
      ensured: mkTool({ client: retryClient }),
    });
    const abortController = new AbortController();
    const client = abortingClient(abortController, abortError());
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const appTool = mkTool({ config, client });
    const execution = appTool
      .buildForApp({ param: 'test' }, vi.fn())
      .execute(abortController.signal);
    abortController.abort();

    // The abort stays an abort: the App path is not replayable and keeps
    // its classification.
    await expect(execution).rejects.toThrow('Tool call aborted');
    expect(discoverToolsForServer).not.toHaveBeenCalled();

    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() => {
      expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
    });
    expect(client.callTool).toHaveBeenCalledTimes(1);
    expect(retryClient.callTool).not.toHaveBeenCalled();
  });

  it('does not repair the connection when the abort left it connected', async () => {
    const retryClient = okClient();
    const { config, discoverToolsForServer } = registry({
      ensured: mkTool({ client: retryClient }),
    });
    const abortController = new AbortController();
    const client = abortingClient(abortController, abortError());
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const executePromise = exec(
      mkTool({ config, client }),
      'test',
      abortController.signal,
    );
    abortController.abort();

    await expect(executePromise).rejects.toThrow('Tool call aborted');

    // A later disconnect that walked through CONNECTING (an ordinary
    // reconnect, not a teardown of a live session) must not trigger it
    // either.
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTING);
    await Promise.resolve();
    expect(discoverToolsForServer).not.toHaveBeenCalled();

    // Finish the sequence: the latch has to clear on the CONNECTING step or
    // this drop looks like abort damage and fires a second reconnect on top
    // of the one already in flight.
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await Promise.resolve();
    expect(discoverToolsForServer).not.toHaveBeenCalled();

    expect(client.callTool).toHaveBeenCalledTimes(1);
    expect(retryClient.callTool).not.toHaveBeenCalled();
  });

  it('drops the repair listener when the status never reports the teardown', async () => {
    // A cancel whose teardown never reaches this process must not leak a
    // registry listener (and the invocation it captures) for the life of
    // the process.
    vi.useFakeTimers();
    try {
      const retryClient = okClient();
      const { config, discoverToolsForServer } = registry({
        ensured: mkTool({ client: retryClient }),
      });
      const abortController = new AbortController();
      const client = abortingClient(abortController, abortError());
      updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
      const executePromise = exec(
        mkTool({ config, client }),
        'test',
        abortController.signal,
      );
      abortController.abort();
      await expect(executePromise).rejects.toThrow('Tool call aborted');

      await vi.advanceTimersByTimeAsync(60_001);

      // The listener is gone, so the late teardown no longer repairs.
      updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
      await Promise.resolve();
      expect(discoverToolsForServer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not repair a server the operator disconnected after the abort', async () => {
    const retryClient = okClient();
    const { config, discoverToolsForServer } = registry({
      ensured: mkTool({ client: retryClient }),
    });
    const abortController = new AbortController();
    // Deliberate teardown writes the same CONNECTED -> DISCONNECTED
    // transition, so the transition alone cannot tell it apart. The owner
    // records the intent before it closes the transport; this client has no
    // `getStatus` method, exactly like the raw SDK `Client` production
    // passes to the tool.
    const client = abortingClient(abortController, abortError());
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const executePromise = exec(
      mkTool({ config, client }),
      'test',
      abortController.signal,
    );
    abortController.abort();
    await expect(executePromise).rejects.toThrow('Tool call aborted');

    // Operator Disconnect / disable / shutdown: `McpClient.disconnect()`
    // records the intent, then writes DISCONNECTED.
    markMCPServerTeardownIntent(serverName);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await Promise.resolve();
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(client.callTool).toHaveBeenCalledTimes(1);
  });

  it('does not repair a drop that belongs to a sibling connection sharing the name', async () => {
    // The pool keeps one entry per `serverName + fingerprint`, so two live
    // connections can share a name. A sibling's transport error writes
    // DISCONNECTED for the shared name; this invocation's own connection is
    // still CONNECTED, so that drop is not its damage and must not restart
    // a healthy transport other sessions are using.
    const retryClient = okClient();
    const { config, discoverToolsForServer } = registry({
      ensured: mkTool({ client: retryClient }),
    });
    const abortController = new AbortController();
    const client = abortingClient(abortController, abortError());
    // Both connections are live: this invocation's client and the sibling.
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    recordMCPConnectionStatus({ id: 'sibling' }, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const executePromise = exec(
      mkTool({ config, client }),
      'test',
      abortController.signal,
    );
    abortController.abort();
    await expect(executePromise).rejects.toThrow('Tool call aborted');

    // The sibling reports a transport error for the shared name. This
    // connection records nothing, so its own status stays CONNECTED.
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await Promise.resolve();
    expect(discoverToolsForServer).not.toHaveBeenCalled();

    // This invocation's own transport is the one that dies.
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() => {
      expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
    });
    expect(client.callTool).toHaveBeenCalledTimes(1);
    expect(retryClient.callTool).not.toHaveBeenCalled();
  });

  it('keeps the listener armed when a teardown it declined precedes its own drop', async () => {
    // The intent marker is name-keyed and process-wide, so a sibling
    // connection's deliberate teardown can land inside this invocation's
    // window. Declining that transition must not consume the one-shot
    // listener: the abort damage follows it, and after it the marker is
    // cleared by the reconnect that a *healthy* sibling completes.
    const retryClient = okClient();
    const { config, discoverToolsForServer } = registry({
      ensured: mkTool({ client: retryClient }),
    });
    const abortController = new AbortController();
    const client = abortingClient(abortController, abortError());
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const executePromise = exec(
      mkTool({ config, client }),
      'test',
      abortController.signal,
    );
    abortController.abort();
    await expect(executePromise).rejects.toThrow('Tool call aborted');

    markMCPServerTeardownIntent(serverName);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await Promise.resolve();
    expect(discoverToolsForServer).not.toHaveBeenCalled();

    // A sibling came back up and cleared the marker; this invocation's own
    // dead transport now reports the drop. The listener has to still be
    // there to repair it.
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() => {
      expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
    });
    expect(client.callTool).toHaveBeenCalledTimes(1);
  });

  it('repairs again once the deliberate teardown marker is gone', async () => {
    const retryClient = okClient();
    const { config, discoverToolsForServer } = registry({
      ensured: mkTool({ client: retryClient }),
    });
    const abortController = new AbortController();
    const client = abortingClient(abortController, abortError());
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const executePromise = exec(
      mkTool({ config, client }),
      'test',
      abortController.signal,
    );
    abortController.abort();
    await expect(executePromise).rejects.toThrow('Tool call aborted');

    // A stale marker from an earlier teardown that has since been undone by
    // a fresh CONNECTED must not suppress the repair for this abort.
    markMCPServerTeardownIntent(serverName);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() => {
      expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
    });
    expect(client.callTool).toHaveBeenCalledTimes(1);
  });

  it('keeps one pending repair per server when a batch is cancelled at once', async () => {
    // One Escape aborts every MCP call in flight, so several invocations for
    // the same server arm a repair in the same tick. Each arm used to stack a
    // listener, a 60s timer and its invocation; the last one to arm now owns
    // the single repair, and the earlier ones detach.
    const controller = new AbortController();
    const registries = Array.from({ length: 3 }, () => registry());
    const calls = registries.map(({ config }) =>
      mkTool({ config, client: abortingClient(controller) }),
    );
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const executions = calls.map((call) =>
      exec(call, 'test', controller.signal),
    );
    controller.abort();
    await Promise.allSettled(executions);

    // The transport dies once, after the cancels. Only the repair that
    // survived may run, so exactly one invocation's registry is exercised.
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() => {
      const repaired = registries.filter(
        ({ discoverToolsForServer }) =>
          discoverToolsForServer.mock.calls.length > 0,
      );
      expect(repaired).toHaveLength(1);
    });
    await Promise.resolve();
    expect(
      registries.filter(
        ({ discoverToolsForServer }) =>
          discoverToolsForServer.mock.calls.length > 0,
      ),
    ).toHaveLength(1);
  });

  it('does not classify a parent abort wrapped by the MCP SDK as a timeout', async () => {
    const requestCancelled = coded('Request cancelled');
    const discoverToolsForServer = vi.fn();
    const client: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        (_params, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => reject(requestCancelled),
              { once: true },
            );
          }),
      ),
    };
    const mockConfig = {
      getToolRegistry: () => ({
        discoverToolsForServer,
        ensureTool: vi.fn(),
      }),
    };
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const abortController = new AbortController();
    const executePromise = exec(
      mkTool({ trust: true, config: mockConfig, client }),
      'test',
      abortController.signal,
    );

    // The transport reports the drop while the call is still pending, then
    // the caller aborts. No later transition is coming, so the repair has
    // to run on the already-reported state or the dead transport survives.
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    abortController.abort();

    const rejection = await executePromise.catch((error) => error);
    expect(rejection).toMatchObject({ name: 'AbortError' });
    expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
    expect(client.callTool).toHaveBeenCalledTimes(1);
    expect(rejection).not.toMatchObject({
      errorType: ToolErrorType.EXECUTION_TIMEOUT,
    });
  });

  it('leaves a connection that was already down before the call alone', async () => {
    const requestCancelled = coded('Request cancelled');
    const discoverToolsForServer = vi.fn();
    const client: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        (_params, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => reject(requestCancelled),
              { once: true },
            );
          }),
      ),
    };
    const mockConfig = {
      getToolRegistry: () => ({
        discoverToolsForServer,
        ensureTool: vi.fn(),
      }),
    };
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    const abortController = new AbortController();
    const executePromise = exec(
      mkTool({ trust: true, config: mockConfig, client }),
      'test',
      abortController.signal,
    );

    abortController.abort();

    const rejection = await executePromise.catch((error) => error);
    expect(rejection).toMatchObject({ name: 'AbortError' });
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(client.callTool).toHaveBeenCalledTimes(1);

    // A later lifetime belongs to someone else's reconnect, not this call.
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    await Promise.resolve();
    expect(discoverToolsForServer).not.toHaveBeenCalled();
  });
});
