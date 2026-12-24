/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AppPlugin, CliFrameworkFactory } from '@qwen-code/cli';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  const server = framework.createAcpServer({
    argv: {},
    connection: { extMethod: vi.fn() },
    manager: { provideHost: vi.fn(), subscribe: vi.fn() },
    managerReady: Promise.resolve(),
  } as unknown as AcpServerParams);
  const guarded = framework
    .plugins()
    .some((plugin) => plugin instanceof DaemonToolGuardPlugin);
  return { server, guarded };
}

afterEach(() => vi.unstubAllEnvs());

describe('QwenAcpAppFramework', () => {
  it('takes the private variables out of the environment', async () => {
    vi.stubEnv(CAPABILITY, 'secret');
    vi.stubEnv(GUARD, 'required-v1');
    vi.stubEnv(PROVIDER, 'attached-v1');
    const { server } = create();
    for (const name of [CAPABILITY, GUARD, PROVIDER]) {
      expect(process.env).not.toHaveProperty(name);
    }
    await expect(
      server.initialize({ protocolVersion: 1 }),
    ).rejects.toMatchObject({ code: -32602 });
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
});
