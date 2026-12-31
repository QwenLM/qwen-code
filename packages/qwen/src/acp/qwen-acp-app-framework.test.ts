/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AppPlugin, CliFrameworkFactory } from '@qwen-code/cli';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonSessionAccessPlugin } from './daemon-session-access.js';
import { DaemonSkillHookTrustPlugin } from './daemon-skill-hook-trust.js';
import { DaemonSubSessionsPlugin } from './daemon-sub-sessions.js';
import { DaemonToolGuardPlugin } from './daemon-tool-guard.js';
import { QwenAcpAppFramework } from './qwen-acp-app-framework.js';

type FactoryArgs = Parameters<CliFrameworkFactory>;

const CAPABILITY = 'QWEN_CODE_PRIVATE_ACP_CAPABILITY';
const GUARD = 'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD';
const PROVIDER = 'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER';

class TestFramework extends QwenAcpAppFramework {
  plugins(): readonly AppPlugin[] {
    return this.createAppPlugins();
  }
}

function create() {
  const framework = new TestFramework(
    new AbortController().signal,
    {} as FactoryArgs[1],
    {} as FactoryArgs[3],
  );
  const rawConnection = {
    extMethod: vi.fn(),
    sessionUpdate: vi.fn(async () => {}),
  };
  const server = framework.createAcpServer({
    argv: {},
    connection: rawConnection,
    manager: {
      provideHost: vi.fn(),
      subscribe: vi.fn(),
      shutdown: vi.fn(async () => {}),
    },
    managerReady: Promise.resolve(),
  } as unknown as AcpServerParams);
  const plugins = framework.plugins();
  const guarded = plugins.some(
    (plugin) => plugin instanceof DaemonToolGuardPlugin,
  );
  const subSessions = plugins.some(
    (plugin) => plugin instanceof DaemonSubSessionsPlugin,
  );
  const sessionAccess = plugins.some(
    (plugin) => plugin instanceof DaemonSessionAccessPlugin,
  );
  const skillHookTrust = plugins.some(
    (plugin) => plugin instanceof DaemonSkillHookTrustPlugin,
  );
  return {
    server,
    guarded,
    subSessions,
    sessionAccess,
    skillHookTrust,
    rawConnection,
  };
}

afterEach(() => vi.unstubAllEnvs());

describe('QwenAcpAppFramework', () => {
  it('takes the private variables out of the environment', async () => {
    vi.stubEnv(CAPABILITY, 'secret');
    vi.stubEnv(GUARD, 'required-v1');
    vi.stubEnv(PROVIDER, 'attached-v1');
    const { server, subSessions, sessionAccess, skillHookTrust } = create();
    expect(subSessions).toBe(true);
    expect(sessionAccess).toBe(true);
    expect(skillHookTrust).toBe(true);
    for (const name of [CAPABILITY, GUARD, PROVIDER]) {
      expect(process.env).not.toHaveProperty(name);
    }
    await expect(
      server.initialize({ protocolVersion: 1 }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('omits daemon-only plugins when not launched under a private daemon parent', () => {
    const { subSessions, sessionAccess, skillHookTrust } = create();
    expect(subSessions).toBe(false);
    expect(sessionAccess).toBe(false);
    expect(skillHookTrust).toBe(false);
  });

  it.each([
    ['required', 'required-v1', undefined, true],
    ['not required', undefined, undefined, false],
    ['backed by an external provider', 'required-v1', 'attached-v1', false],
  ])(
    'acknowledges the guard only when installed: %s',
    async (_name, guard, provider, expected) => {
      vi.stubEnv(GUARD, guard);
      vi.stubEnv(PROVIDER, provider);
      const { server, guarded } = create();
      const response = await server.initialize({ protocolVersion: 1 });
      expect(guarded).toBe(expected);
      expect(
        response._meta?.['qwen-code/external-tool-guard-ready'] ===
          'required-v1',
      ).toBe(expected);
    },
  );

  it('wraps params.connection via Proxy and emits _meta.usage on assistant turns', async () => {
    const { server, rawConnection } = create();
    const internal = server as unknown as {
      connection: unknown;
      onThreadEvent(sessionId: string, event: Record<string, unknown>): void;
      dispose(): Promise<void>;
    };
    expect(internal.connection).not.toBe(rawConnection);
    internal.onThreadEvent('11111111-1111-4111-8111-11111111111a', {
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        uuid: 'a-1',
        message: { usage: { input_tokens: 10, output_tokens: 5 } },
      },
    });
    expect(rawConnection.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: '11111111-1111-4111-8111-11111111111a',
        update: expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          _meta: expect.objectContaining({
            usage: expect.objectContaining({
              inputTokens: 10,
              outputTokens: 5,
            }),
            durationMs: expect.any(Number),
          }),
        }),
      }),
    );
    await internal.dispose();
  });
});
