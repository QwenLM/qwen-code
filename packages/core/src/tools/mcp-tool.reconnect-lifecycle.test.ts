/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MCPServerStatus,
  isMCPServerTeardownIntent,
  markMCPConnectionTeardownIntent,
  markMCPServerTeardownIntent,
  recordMCPConnectionStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';
import type { McpDirectClient } from './mcp-tool.js';
import {
  exec,
  failing,
  noTruncation,
  okClient,
  registry,
  safeTool,
  serverName,
  textResult,
} from './mcp-tool.repair.test-helper.js';

describe('DiscoveredMCPTool reconnect lifecycle', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    removeMCPServerStatus(serverName);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('does not reconnect a server the owner stopped while a call was in flight', async () => {
    // `McpClient.disconnect()` marks the intent, then writes DISCONNECTED,
    // then closes the transport. The in-flight call rejects with a
    // connection error rather than an AbortError, so the non-abort path
    // reaches `shouldAttemptReconnect` with the marker already set.
    const toolName = 'literature.search_pubmed';
    const { config, discoverToolsForServer, ensureTool } = registry({
      ensured: safeTool({ toolName, client: okClient() }),
      extra: noTruncation,
    });
    const mockMcpClient = failing(new Error('Connection closed'));
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const reconnectTool = safeTool({
      toolName,
      config,
      client: mockMcpClient,
    });

    const executePromise = exec(reconnectTool);
    markMCPServerTeardownIntent(serverName);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);

    await expect(executePromise).rejects.toThrow('Connection closed');
    expect(mockMcpClient.callTool).toHaveBeenCalledTimes(1);
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(ensureTool).not.toHaveBeenCalled();
  });

  it('keeps a stopped connection stopped after a sibling clears the name', async () => {
    // The pool keeps one entry per `serverName + fingerprint`, so two live
    // connections share a name. A's owner stops A and records intent on the
    // connection; B comes back up and its CONNECTED write clears the
    // name-keyed marker. A's pending call then rejects late. Name-keyed
    // provenance has forgotten A's stop by then, so the guard has to read
    // the connection to keep A stopped.
    const toolName = 'literature.search_pubmed';
    const { config, discoverToolsForServer, ensureTool } = registry({
      ensured: safeTool({ toolName, client: okClient() }),
      extra: noTruncation,
    });
    let rejectCall: ((error: Error) => void) | undefined;
    const clientA: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectCall = reject;
          }),
      ),
    };
    const siblingB = { id: 'sibling-b' };
    recordMCPConnectionStatus(clientA, MCPServerStatus.CONNECTED);
    recordMCPConnectionStatus(siblingB, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const toolA = safeTool({ toolName, config, client: clientA });

    const executePromise = exec(toolA);
    // A's owner stops it: intent lands on the connection, then DISCONNECTED.
    markMCPConnectionTeardownIntent(clientA);
    markMCPServerTeardownIntent(serverName);
    recordMCPConnectionStatus(clientA, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    // B's surviving connection publishes the aggregate, which drops the
    // name-keyed marker.
    recordMCPConnectionStatus(siblingB, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    expect(isMCPServerTeardownIntent(serverName)).toBe(false);

    // Only now does A's pending call reject with a plain connection error.
    rejectCall!(new Error('Connection closed'));

    await expect(executePromise).rejects.toThrow('Connection closed');
    expect(clientA.callTool).toHaveBeenCalledTimes(1);
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(ensureTool).not.toHaveBeenCalled();
  });

  it('repairs a tracked connection even while another owner has the name stopped', async () => {
    // A sibling's owner stops the shared *name* while A keeps its own
    // CONNECTED status. The name-keyed marker describes the sibling, not A,
    // so A's unasked drop is still abort damage and must be repaired rather
    // than vetoed by a stop recorded for someone else.
    const toolName = 'literature.search_pubmed';
    const newMockMcpClient: McpDirectClient = {
      callTool: vi.fn().mockResolvedValueOnce(textResult('Repaired')),
    };
    const { config, ensureTool } = registry({
      ensured: safeTool({ toolName, client: newMockMcpClient }),
      extra: noTruncation,
    });
    let rejectCall: ((error: Error) => void) | undefined;
    const clientA: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectCall = reject;
          }),
      ),
    };
    recordMCPConnectionStatus(clientA, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const toolA = safeTool({ toolName, config, client: clientA });

    const executePromise = exec(toolA);
    // Another owner stops the name; A's own status is untouched.
    markMCPServerTeardownIntent(serverName);
    recordMCPConnectionStatus(clientA, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    rejectCall!(new Error('Connection closed'));

    const result = await executePromise;
    expect(result.llmContent).toEqual([{ text: 'Repaired' }]);
    expect(ensureTool).toHaveBeenCalledWith(toolA.name);
  });

  it('leaves a live sibling recoverable after cleaning up a failed acquire', async () => {
    // A failed acquire of a sibling is disposed of while a live connection A
    // shares the name. That cleanup only closes the sibling's own transport:
    // no owner stop lands on A, so A's later unasked drop is still abort
    // damage and gets repaired.
    const toolName = 'literature.search_pubmed';
    const newMockMcpClient: McpDirectClient = {
      callTool: vi.fn().mockResolvedValueOnce(textResult('Repaired')),
    };
    const { config, ensureTool } = registry({
      ensured: safeTool({ toolName, client: newMockMcpClient }),
      extra: noTruncation,
    });
    let rejectCall: ((error: Error) => void) | undefined;
    const clientA: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectCall = reject;
          }),
      ),
    };
    const failedSibling = { id: 'failed-sibling' };
    recordMCPConnectionStatus(clientA, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const toolA = safeTool({ toolName, config, client: clientA });

    const executePromise = exec(toolA);
    // The sibling's failed acquire: its own transport is stopped, nothing is
    // recorded against A and no name-wide owner stop is minted.
    recordMCPConnectionStatus(failedSibling, MCPServerStatus.DISCONNECTED);
    expect(isMCPServerTeardownIntent(serverName)).toBe(false);
    // A now dies unasked; nothing covers it, so it is repairable.
    recordMCPConnectionStatus(clientA, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    rejectCall!(new Error('Connection closed'));

    const result = await executePromise;
    expect(result.llmContent).toEqual([{ text: 'Repaired' }]);
    expect(ensureTool).toHaveBeenCalledWith(toolA.name);
  });

  it('repairs a connection that dies unasked while its sibling shares the name', async () => {
    // Positive control for the test above: the invocation's own connection
    // was stopped by nobody, so a connection error is still eligible for
    // repair even though a healthy sibling shares the name.
    const toolName = 'literature.search_pubmed';
    const newMockMcpClient: McpDirectClient = {
      callTool: vi.fn().mockResolvedValueOnce(textResult('Repaired')),
    };
    const { config, ensureTool } = registry({
      ensured: safeTool({ toolName, client: newMockMcpClient }),
      extra: noTruncation,
    });
    let rejectCall: ((error: Error) => void) | undefined;
    const clientA: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectCall = reject;
          }),
      ),
    };
    const siblingB = { id: 'sibling-b' };
    recordMCPConnectionStatus(clientA, MCPServerStatus.CONNECTED);
    recordMCPConnectionStatus(siblingB, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const toolA = safeTool({ toolName, config, client: clientA });

    const executePromise = exec(toolA);
    // Nobody asked for this drop: A's transport just dies.
    recordMCPConnectionStatus(clientA, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    rejectCall!(new Error('Connection closed'));

    const result = await executePromise;
    expect(result.llmContent).toEqual([{ text: 'Repaired' }]);
    expect(clientA.callTool).toHaveBeenCalledTimes(1);
    expect(ensureTool).toHaveBeenCalledWith(toolA.name);
  });

  it('does not reconnect on the name while its own connection is healthy', async () => {
    // Inverse of the teardown veto: a sibling's drop writes DISCONNECTED to
    // the shared name while this invocation's own transport is still
    // CONNECTED. Reading the name would repair a connection that never
    // died; the reconnect decision has to read the same identity the veto
    // does.
    const toolName = 'literature.search_pubmed';
    const { config, discoverToolsForServer, ensureTool } = registry({
      ensured: safeTool({ toolName, client: okClient() }),
      extra: noTruncation,
    });
    let rejectCall: ((error: Error) => void) | undefined;
    const clientA: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectCall = reject;
          }),
      ),
    };
    const siblingB = { id: 'sibling-b' };
    recordMCPConnectionStatus(clientA, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const toolA = safeTool({ toolName, config, client: clientA });

    const executePromise = exec(toolA);
    // B dies; the aggregate name follows it even though A is still up.
    recordMCPConnectionStatus(siblingB, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    rejectCall!(new Error('Invalid parameters'));

    await expect(executePromise).rejects.toThrow('Invalid parameters');
    expect(clientA.callTool).toHaveBeenCalledTimes(1);
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(ensureTool).not.toHaveBeenCalled();
  });

  it('reconnects a connection that reports DISCONNECTED while the name is healthy', async () => {
    // The other inverse: A died and reports DISCONNECTED, but a healthy
    // sibling keeps the shared name at CONNECTED. The error prose is
    // deliberately unrecognized so only the status can route it.
    const toolName = 'literature.search_pubmed';
    const newMockMcpClient: McpDirectClient = {
      callTool: vi.fn().mockResolvedValueOnce(textResult('Repaired')),
    };
    const { config, discoverToolsForServer, ensureTool } = registry({
      ensured: safeTool({ toolName, client: newMockMcpClient }),
      extra: noTruncation,
    });
    let rejectCall: ((error: Error) => void) | undefined;
    const clientA: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectCall = reject;
          }),
      ),
    };
    const siblingB = { id: 'sibling-b' };
    recordMCPConnectionStatus(clientA, MCPServerStatus.CONNECTED);
    recordMCPConnectionStatus(siblingB, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const toolA = safeTool({ toolName, config, client: clientA });

    const executePromise = exec(toolA);
    recordMCPConnectionStatus(clientA, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    rejectCall!(new Error('Invalid parameters'));

    const result = await executePromise;
    expect(result.llmContent).toEqual([{ text: 'Repaired' }]);
    expect(clientA.callTool).toHaveBeenCalledTimes(1);
    expect(discoverToolsForServer).toHaveBeenCalledWith(serverName, false);
    expect(ensureTool).toHaveBeenCalledWith(toolA.name);
  });

  it('still reconnects an untracked connection through the name-only fallback', async () => {
    // Legacy single-connection callers never record a per-connection
    // status. The name has to keep driving repair for them.
    const { config, discoverToolsForServer } = registry({
      ensured: safeTool({ client: okClient() }),
      extra: noTruncation,
    });
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);

    await exec(
      safeTool({
        config,
        client: failing(new Error('Invalid parameters')),
      }),
    );

    expect(discoverToolsForServer).toHaveBeenCalledWith(serverName, false);
  });

  it('suppresses a stopped generation while repairing the one that replaced it', async () => {
    // A restart reuses the connection marker, so the marker alone
    // cannot separate the lifetime a call started in from the one now live.
    // Clearing the marker on CONNECTED repairs the new generation but would
    // also revive a late rejection belonging to the stopped old one, and
    // never clearing it wedges every later call. Both properties come from
    // filing the stop against the generation that was live at teardown.
    const toolName = 'literature.search_pubmed';

    // Arm 1: a call from the stopped generation rejects after the restart.
    const { config, discoverToolsForServer, ensureTool } = registry({
      ensured: safeTool({ toolName, client: okClient() }),
      extra: noTruncation,
    });
    let rejectStopped: ((error: Error) => void) | undefined;
    const restartedClient: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectStopped = reject;
          }),
      ),
    };
    recordMCPConnectionStatus(restartedClient, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const stoppedTool = safeTool({
      toolName,
      config,
      client: restartedClient,
    });
    const stoppedCall = exec(stoppedTool);

    // Operator stops g1, then restarts onto the same client as g2.
    markMCPConnectionTeardownIntent(restartedClient);
    recordMCPConnectionStatus(restartedClient, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    recordMCPConnectionStatus(restartedClient, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);

    // Only now does g1's pending promise reject.
    rejectStopped!(new Error('Connection closed'));

    await expect(stoppedCall).rejects.toThrow('Connection closed');
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(ensureTool).not.toHaveBeenCalled();

    // Arm 2: a call on the fresh generation still repairs when it drops
    // unasked. Same client, same marker history, a later generation — the
    // only thing that differs is that this call started after the restart.
    const { config: config2, ensureTool: ensureTool2 } = registry({
      ensured: safeTool({ toolName, client: okClient() }),
      extra: noTruncation,
    });
    let rejectFresh: ((error: Error) => void) | undefined;
    restartedClient.callTool = vi.fn().mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectFresh = reject;
        }),
    );
    const freshTool = safeTool({
      toolName,
      config: config2,
      client: restartedClient,
    });
    const freshCall = exec(freshTool);

    recordMCPConnectionStatus(restartedClient, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    rejectFresh!(new Error('Connection closed'));

    const result = await freshCall;
    expect(result.llmContent).toEqual([{ text: 'OK' }]);
    expect(ensureTool2).toHaveBeenCalledWith(freshTool.name);
  });

  it('suppresses a stopped generation across two reconnects on the same client', async () => {
    // One reconnect is not enough to forget a stop. A call pending in g1
    // survives a g2 and a g3 on the same connection marker, so the marker filed
    // against g1 has to outlive both bumps: repairing on its late rejection
    // would replay an invocation the owner had already cancelled.
    const toolName = 'literature.search_pubmed';
    const { config, discoverToolsForServer, ensureTool } = registry({
      ensured: safeTool({ toolName, client: okClient() }),
      extra: noTruncation,
    });
    let rejectStopped: ((error: Error) => void) | undefined;
    const client: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectStopped = reject;
          }),
      ),
    };
    // g1 is live when the invocation starts.
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const stoppedCall = exec(safeTool({ toolName, config, client }));

    // Operator stops g1, then the same client reconnects twice more. g1's
    // pending promise never settled in between.
    markMCPConnectionTeardownIntent(client);
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);

    // Only now does g1's pending promise reject, two lifetimes late.
    rejectStopped!(new Error('Connection closed'));

    await expect(stoppedCall).rejects.toThrow('Connection closed');
    expect(client.callTool).toHaveBeenCalledTimes(1);
    expect(discoverToolsForServer).not.toHaveBeenCalled();
    expect(ensureTool).not.toHaveBeenCalled();
  });

  it('repairs an unasked drop on the generation two reconnects on', async () => {
    // Positive control for the test above: the stop stays filed against g1
    // without freezing the transport. A call that starts in g3 and dies
    // unasked must still repair, or two reconnects would wedge the server.
    const toolName = 'literature.search_pubmed';
    const { config, discoverToolsForServer, ensureTool } = registry({
      ensured: safeTool({ toolName, client: okClient() }),
      extra: noTruncation,
    });
    let rejectFresh: ((error: Error) => void) | undefined;
    const client: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectFresh = reject;
          }),
      ),
    };
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    markMCPConnectionTeardownIntent(client);
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    // g3 is the lifetime this invocation starts in.
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);

    const freshTool = safeTool({ toolName, config, client });
    const freshCall = exec(freshTool);
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    rejectFresh!(new Error('Connection closed'));

    const result = await freshCall;
    expect(result.llmContent).toEqual([{ text: 'OK' }]);
    expect(ensureTool).toHaveBeenCalledWith(freshTool.name);
    expect(discoverToolsForServer).toHaveBeenCalledTimes(1);
  });

  it('keeps a stopped generation stopped when its rejection precedes the reconnect', async () => {
    // Control for the test above: with no restart in between, the stop still
    // suppresses the late rejection. Distinguishes "a fresh lifetime" from
    // "the same stopped one" rather than merely proving a marker is absent.
    const toolName = 'literature.search_pubmed';
    const { config, discoverToolsForServer } = registry({
      ensured: safeTool({ toolName, client: okClient() }),
      extra: noTruncation,
    });
    let rejectCall: ((error: Error) => void) | undefined;
    const client: McpDirectClient = {
      callTool: vi.fn().mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectCall = reject;
          }),
      ),
    };
    recordMCPConnectionStatus(client, MCPServerStatus.CONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    const tool = safeTool({ toolName, config, client });
    const call = exec(tool);

    markMCPConnectionTeardownIntent(client);
    recordMCPConnectionStatus(client, MCPServerStatus.DISCONNECTED);
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    rejectCall!(new Error('Connection closed'));

    await expect(call).rejects.toThrow('Connection closed');
    expect(discoverToolsForServer).not.toHaveBeenCalled();
  });
});
