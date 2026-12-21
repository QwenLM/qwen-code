/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  hostedActionParkRegistration,
  hostedApprovalResumeShapeRefusal,
  hostedCommandStepResumeShapeRefusal,
  registerHostedActionPark,
  setHostedActionParkListener,
} from './hosted-action-parking.js';
import { hostedConfigScopedOwnerId } from './hosted-hook-session.js';
import { hostedDurableMcpOwnerId } from './hosted-mcp-session.js';

describe('hostedApprovalResumeShapeRefusal', () => {
  const broker = {};
  const files = { toolProfile: 'hosted-workspace-files/1' };

  it('admits a tool profile with a Broker and a memory-only Session', () => {
    expect(hostedApprovalResumeShapeRefusal(files, broker)).toBeUndefined();
    expect(
      hostedApprovalResumeShapeRefusal({ memory: {} }, undefined),
    ).toBeUndefined();
  });

  const configOwner = {
    broker: {
      runtimeSessionId: hostedConfigScopedOwnerId(
        { tenantId: 'tenant', workspaceId: 'workspace', sessionId: 'session' },
        1,
      ),
    },
  };
  const activationOwner = {
    broker: { runtimeSessionId: 'hooks-activation-0' },
  };

  it('admits Hooks only on a config-scoped Hook owner', () => {
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, hooks: configOwner },
        broker,
      ),
    ).toBeUndefined();
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, hooks: activationOwner },
        broker,
      ),
    ).toBe('hooks_activation_owner');
  });

  const mcpOwner = {
    broker: {
      runtimeSessionId: hostedDurableMcpOwnerId(
        { tenantId: 'tenant', workspaceId: 'workspace', sessionId: 'session' },
        undefined,
      ),
    },
  };

  it('admits MCP on a durable or config-scoped owner, and Hooks that borrow it', () => {
    for (const mcp of [mcpOwner, configOwner])
      expect(
        hostedApprovalResumeShapeRefusal({ ...files, mcp }, broker),
      ).toBeUndefined();
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, mcp: mcpOwner, hooks: mcpOwner },
        broker,
      ),
    ).toBeUndefined();
    // An MCP Session with settings but no configuration rows takes the
    // latest Hook execution's owner, which may be activation-scoped.
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, mcp: activationOwner, hooks: activationOwner },
        broker,
      ),
    ).toBe('mcp_activation_owner');
    expect(
      hostedApprovalResumeShapeRefusal(
        { ...files, mcp: mcpOwner, hooks: activationOwner },
        broker,
      ),
    ).toBe('hooks_activation_owner');
  });

  it('names the MCP owner before the Hook owner, and both before the tool owner', () => {
    expect(
      hostedApprovalResumeShapeRefusal(
        { hooks: activationOwner, mcp: activationOwner },
        undefined,
      ),
    ).toBe('mcp_activation_owner');
    expect(
      hostedApprovalResumeShapeRefusal({ hooks: activationOwner }, undefined),
    ).toBe('hooks_activation_owner');
  });

  it('refuses a Session with no tool owner to resume through', () => {
    expect(hostedApprovalResumeShapeRefusal(files, undefined)).toBe(
      'no_tool_owner',
    );
    expect(hostedApprovalResumeShapeRefusal({}, broker)).toBe('no_tool_owner');
  });
});

describe('hostedCommandStepResumeShapeRefusal', () => {
  const broker = {};
  const shell = {
    toolProfile: 'hosted-workspace-shell/1',
    extensions: { enabled: true },
  };

  it('admits an extensions Session even with a Hook catalog', () => {
    const withHooks = { ...shell, hooks: {} };
    expect(
      hostedCommandStepResumeShapeRefusal(withHooks, broker),
    ).toBeUndefined();
  });

  it('refuses a Session without enabled extensions or a tool owner', () => {
    expect(
      hostedCommandStepResumeShapeRefusal(
        { ...shell, extensions: { enabled: false } },
        broker,
      ),
    ).toBe('extensions_disabled');
    expect(hostedCommandStepResumeShapeRefusal(shell, undefined)).toBe(
      'no_tool_owner',
    );
  });
});

describe('registerHostedActionPark listener', () => {
  it('notifies only when a registration is installed or an existing one is cleared', () => {
    const session = {} as ManagedSession;
    const listener = vi.fn();
    setHostedActionParkListener(session, listener);

    registerHostedActionPark(session, undefined);
    expect(listener).not.toHaveBeenCalled();

    const registration = {
      promptId: 'prompt-1',
      options: {
        v: 3 as const,
        requestId: 'req-1',
        turnId: 'prompt-1',
        functionCallId: 'call-1',
        toolName: 'write_file',
        inputRevision: 1,
        createdAt: 1,
        expiresAt: 60_000,
        policyRevision: 'policy',
        options: [],
      },
      livePoll: false,
      globProfile: false,
      freeze: () => true,
    };
    registerHostedActionPark(session, registration);
    expect(hostedActionParkRegistration(session)).toBe(registration);
    expect(listener).toHaveBeenCalledTimes(1);

    registerHostedActionPark(session, undefined);
    expect(hostedActionParkRegistration(session)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(2);

    registerHostedActionPark(session, undefined);
    expect(listener).toHaveBeenCalledTimes(2);

    setHostedActionParkListener(session, undefined);
    registerHostedActionPark(session, registration);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
