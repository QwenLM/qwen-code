/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import './__tests__/acp-agent-mocks.js';
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as ts from 'typescript';
import {
  deliverClientMcpMessage,
  selectVisibleHistoryRecords,
  createManagedExternalToolGuard,
} from './acpAgent.js';
import { ToolNames } from '@qwen-code/qwen-code-core';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('deliverClientMcpMessage — reverse tool channel (#5626)', () => {
  type Args = Parameters<typeof deliverClientMcpMessage>;
  const message = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  } as unknown as Args[2];

  it('throws when the ACP connection is not wired yet', async () => {
    await expect(
      deliverClientMcpMessage(undefined, 'srv', message),
    ).rejects.toThrow("client MCP server 'srv' has no ACP connection yet");
  });

  it.each([
    { label: 'undefined', response: {} },
    { label: 'null', response: { payload: null } },
  ])('throws when the parent reply payload is $label', async ({ response }) => {
    const connection = {
      extMethod: vi.fn().mockResolvedValue(response),
    } as unknown as Args[0];
    await expect(
      deliverClientMcpMessage(connection, 'srv', message),
    ).rejects.toThrow(
      "client_mcp/message returned no payload for server 'srv'",
    );
  });

  it('returns the parent reply payload on success', async () => {
    const payload = { jsonrpc: '2.0', id: 1, result: { tools: [] } };
    const extMethod = vi.fn().mockResolvedValue({ payload });
    const connection = { extMethod } as unknown as Args[0];

    await expect(
      deliverClientMcpMessage(connection, 'srv', message),
    ).resolves.toBe(payload);
    expect(extMethod).toHaveBeenCalledWith(expect.anything(), {
      server: 'srv',
      payload: message,
    });
  });

  it('passes the session id to client-hosted MCP extMethod calls when available', async () => {
    const payload = { jsonrpc: '2.0', id: 1, result: { tools: [] } };
    const extMethod = vi.fn().mockResolvedValue({ payload });
    const connection = { extMethod } as unknown as Args[0];

    await expect(
      deliverClientMcpMessage(connection, 'srv', message, 'session-1'),
    ).resolves.toBe(payload);
    expect(extMethod).toHaveBeenCalledWith(expect.anything(), {
      server: 'srv',
      payload: message,
      sessionId: 'session-1',
    });
  });
});

describe('selectVisibleHistoryRecords', () => {
  function makeRecord(
    overrides: Partial<{
      type: string;
      subtype: string;
      systemPayload: unknown;
      forkedFrom: { sessionId: string; messageUuid: string };
    }> = {},
  ) {
    return {
      uuid: `uuid-${Math.random().toString(36).slice(2)}`,
      parentUuid: null,
      sessionId: 'test-session',
      timestamp: '2025-01-01T00:00:00Z',
      type: 'user',
      ...overrides,
    } as never;
  }

  const sourceBoundary = makeRecord({
    type: 'system',
    subtype: 'session_source',
    systemPayload: { sourceType: 'side_task', sourceId: 'parent-1' },
  });

  it('filters records before a side-task source boundary regardless of hideInheritedHistory', () => {
    const inherited = makeRecord({
      forkedFrom: { sessionId: 'parent-1', messageUuid: 'm1' },
    });
    const before = makeRecord();
    const after = makeRecord();
    const records = [inherited, before, sourceBoundary, after];

    const withHide = selectVisibleHistoryRecords(records, true);
    const withoutHide = selectVisibleHistoryRecords(records, false);

    expect(withHide).toEqual([sourceBoundary, after]);
    expect(withoutHide).toEqual([sourceBoundary, after]);
  });

  it('filters forkedFrom records when hideInheritedHistory is true and no boundary exists', () => {
    const inherited = makeRecord({
      forkedFrom: { sessionId: 'parent-1', messageUuid: 'm1' },
    });
    const own = makeRecord();
    const records = [inherited, own];

    expect(selectVisibleHistoryRecords(records, true)).toEqual([own]);
    expect(selectVisibleHistoryRecords(records, false)).toEqual(records);
  });
});

describe('createManagedExternalToolGuard', () => {
  it('forwards only runtime-owned correlation and final invocation data', async () => {
    const extMethod = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createManagedExternalToolGuard({
      extMethod,
    } as unknown as AgentSideConnection);

    await expect(
      guard({
        callId: 'call-1',
        toolName: 'run_shell_command',
        args: { command: 'pwd' },
        signal: new AbortController().signal,
        invocationContext: {
          version: 1,
          sessionId: 'session-1',
          promptId: 'prompt-1',
        },
      }),
    ).resolves.toEqual({ allowed: true });

    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
      {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: { command: 'pwd' },
      },
    );
  });

  it.each([true, false, undefined])(
    'forwards only the true runtime permissionChecked marker (%s)',
    async (permissionChecked) => {
      const extMethod = vi.fn().mockResolvedValue({ allowed: true });
      const guard = createManagedExternalToolGuard({
        extMethod,
      } as unknown as AgentSideConnection);
      const args = { command: 'pwd', permissionChecked: true };

      await expect(
        guard({
          callId: 'call-1',
          toolName: 'run_shell_command',
          args,
          signal: new AbortController().signal,
          sessionId: 'session-1',
          ...(permissionChecked === undefined ? {} : { permissionChecked }),
        }),
      ).resolves.toEqual({ allowed: true });
      expect(extMethod).toHaveBeenCalledExactlyOnceWith(
        SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
        {
          sessionId: 'session-1',
          toolCallId: 'call-1',
          toolName: 'run_shell_command',
          arguments: args,
          ...(permissionChecked === true ? { permissionChecked: true } : {}),
        },
      );
    },
  );

  it('preserves a validated denial reason from the provider', async () => {
    const extMethod = vi.fn().mockResolvedValue({
      allowed: false,
      reason: 'Change ticket is not approved',
    });
    const guard = createManagedExternalToolGuard({
      extMethod,
    } as unknown as AgentSideConnection);

    await expect(
      guard({
        callId: 'call-1',
        toolName: 'run_shell_command',
        args: { command: 'pwd' },
        signal: new AbortController().signal,
        invocationContext: {
          version: 1,
          sessionId: 'session-1',
          promptId: 'prompt-1',
        },
      }),
    ).resolves.toEqual({
      allowed: false,
      reason: 'Change ticket is not approved',
    });
  });

  it('routes context-less shell calls with the scheduler session identity', async () => {
    const extMethod = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createManagedExternalToolGuard({
      extMethod,
    } as unknown as AgentSideConnection);

    await expect(
      guard({
        callId: 'call-1',
        toolName: 'run_shell_command',
        args: { command: 'pwd' },
        signal: new AbortController().signal,
        sessionId: 'session-9',
      }),
    ).resolves.toEqual({ allowed: true });

    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
      {
        sessionId: 'session-9',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: { command: 'pwd' },
      },
    );
  });

  it('fails closed when neither invocation context nor session id exists', async () => {
    const extMethod = vi.fn();
    const guard = createManagedExternalToolGuard({
      extMethod,
    } as unknown as AgentSideConnection);

    await expect(
      guard({
        callId: 'call-1',
        toolName: 'run_shell_command',
        args: { command: 'pwd' },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('requires a session identity');
    expect(extMethod).not.toHaveBeenCalled();
  });

  it('fails closed without a managed invocation context', async () => {
    const extMethod = vi.fn();
    const guard = createManagedExternalToolGuard(
      {
        extMethod,
      } as unknown as AgentSideConnection,
      { externalProviderAttached: true },
    );

    await expect(
      guard({
        callId: 'call-1',
        toolName: 'write_file',
        args: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('requires a runtime invocation context');
    expect(extMethod).not.toHaveBeenCalled();
  });

  it('forwards nested executors to the daemon host guard when a provider is attached', async () => {
    const extMethod = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createManagedExternalToolGuard(
      {
        extMethod,
      } as unknown as AgentSideConnection,
      { externalProviderAttached: true },
    );

    await expect(
      guard({
        callId: 'call-1',
        toolName: ToolNames.AGENT,
        args: {},
        signal: new AbortController().signal,
        invocationContext: {
          version: 1,
          sessionId: 'session-1',
          promptId: 'prompt-1',
        },
      }),
    ).resolves.toEqual({ allowed: true });
    expect(extMethod).toHaveBeenCalledOnce();
  });

  it('resolves non-shell tools locally when only the built-in guard is attached', async () => {
    const extMethod = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createManagedExternalToolGuard({
      extMethod,
    } as unknown as AgentSideConnection);

    await expect(
      guard({
        callId: 'call-1',
        toolName: ToolNames.AGENT,
        args: {},
        signal: new AbortController().signal,
        invocationContext: {
          version: 1,
          sessionId: 'session-1',
          promptId: 'prompt-1',
        },
      }),
    ).resolves.toEqual({ allowed: true });
    await expect(
      guard({
        callId: 'call-2',
        toolName: 'write_file',
        args: {},
        signal: new AbortController().signal,
        invocationContext: {
          version: 1,
          sessionId: 'session-1',
          promptId: 'prompt-1',
        },
      }),
    ).resolves.toEqual({ allowed: true });
    expect(extMethod).not.toHaveBeenCalled();
  });

  it('still routes shell commands to the daemon without an external provider', async () => {
    const extMethod = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createManagedExternalToolGuard({
      extMethod,
    } as unknown as AgentSideConnection);

    await expect(
      guard({
        callId: 'call-1',
        toolName: 'run_shell_command',
        args: { command: 'pwd' },
        signal: new AbortController().signal,
        invocationContext: {
          version: 1,
          sessionId: 'session-1',
          promptId: 'prompt-1',
        },
      }),
    ).resolves.toEqual({ allowed: true });
    expect(extMethod).toHaveBeenCalledOnce();
  });

  // The only link between a worktree-pinned sub-agent's real execution
  // directory and the daemon's containment check.
  it('forwards the invocation directory to the daemon', async () => {
    const extMethod = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createManagedExternalToolGuard({
      extMethod,
    } as unknown as AgentSideConnection);

    await expect(
      guard({
        callId: 'call-1',
        toolName: 'run_shell_command',
        args: { command: 'git status' },
        signal: new AbortController().signal,
        sessionId: 'session-1',
        cwd: '/work/agent-worktree',
      }),
    ).resolves.toEqual({ allowed: true });
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
      {
        sessionId: 'session-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: { command: 'git status' },
        invocationCwd: '/work/agent-worktree',
      },
    );
  });

  // `monitor` spawns its `command` through the same shell, so the built-in
  // daemon policy has to see it too.
  it('routes monitor commands to the daemon without an external provider', async () => {
    const extMethod = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createManagedExternalToolGuard({
      extMethod,
    } as unknown as AgentSideConnection);

    await expect(
      guard({
        callId: 'call-1',
        toolName: ToolNames.MONITOR,
        args: { command: 'npm run build' },
        signal: new AbortController().signal,
        invocationContext: {
          version: 1,
          sessionId: 'session-1',
          promptId: 'prompt-1',
        },
      }),
    ).resolves.toEqual({ allowed: true });
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
      {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: ToolNames.MONITOR,
        arguments: { command: 'npm run build' },
      },
    );
  });

  it('stops waiting when the tool invocation is cancelled', async () => {
    const extMethod = vi.fn(
      () => new Promise<Record<string, unknown>>(() => {}),
    );
    const guard = createManagedExternalToolGuard(
      {
        extMethod,
      } as unknown as AgentSideConnection,
      { externalProviderAttached: true },
    );
    const controller = new AbortController();
    const pending = guard({
      callId: 'call-1',
      toolName: 'write_file',
      args: {},
      signal: controller.signal,
      invocationContext: {
        version: 1,
        sessionId: 'session-1',
        promptId: 'prompt-1',
      },
    });

    controller.abort();

    await expect(pending).rejects.toThrow('aborted');
    expect(extMethod).toHaveBeenCalledTimes(1);
  });
});

describe('QwenAgent runtime-root pinning choke point', () => {
  it('routes every per-request runtime-root pin through runWithPinnedRuntimeBaseDir', () => {
    // #10095 fixed handlers that composed the runtime-root routing by hand
    // and picked up the stale `this.settings` cache. Per-request handlers now
    // go through `runWithPinnedRuntimeBaseDirForRequest`, which resolves the
    // settings from the request cwd itself, and everything else through the
    // shared helper. A handler naming `runWithAcpRuntimeOutputDir` directly —
    // as a call, via an alias, or via an aliased import — is exactly the
    // shape that regressed, and no behavioral test can see the difference
    // (both spellings reach the same function), so pin the source. Walk the
    // AST rather than lines: comments, string literals and import formatting
    // cannot false-positive, the canonical un-aliased import specifier is the
    // one exempt mention, and the only other mention must be the shared
    // helper's own delegation. The per-request handlers themselves are pinned
    // behaviorally (settings/cwd reaching the mock) by the routing tests above.
    const sourcePath = 'src/acp-integration/acpAgent.ts';
    const source = readFileSync(sourcePath, 'utf8');
    const lines = source.split('\n');
    const sourceFile = ts.createSourceFile(
      sourcePath,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const mentions: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === 'runWithAcpRuntimeOutputDir') {
        // `import { runWithAcpRuntimeOutputDir } from …` binds the name
        // without an alias (`propertyName` is unset). An aliased specifier
        // (`runWithAcpRuntimeOutputDir as pin`) keeps this identifier under
        // `propertyName` and is reported like any other mention.
        const isCanonicalImport =
          ts.isImportSpecifier(node.parent) &&
          node.parent.propertyName === undefined;
        if (!isCanonicalImport) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(
            node.getStart(sourceFile),
          );
          mentions.push(`${line + 1}: ${lines[line]!.trim()}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    expect(
      mentions,
      `acpAgent.ts must not name runWithAcpRuntimeOutputDir directly. Handlers serving a caller-supplied cwd route through this.runWithPinnedRuntimeBaseDirForRequest; only callers holding deliberately scoped settings may use this.runWithPinnedRuntimeBaseDir (see #10095). Direct mentions at:\n${mentions.join('\n')}`,
    ).toEqual([
      expect.stringMatching(
        /^\d+: return runWithAcpRuntimeOutputDir\(settings, cwd, operation\);$/,
      ),
    ]);
  });
});
