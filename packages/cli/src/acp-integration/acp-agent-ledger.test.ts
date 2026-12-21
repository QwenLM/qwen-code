/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import { QWEN_CODE_SERVE_ENV } from '../config/acp-channel-fallback.js';
import { Session } from './session/Session.js';

describe('QwenAgent ledger wiring', () => {
  it('wires no ledger witness on a Conversations-marked child even under serve', async () => {
    // The marker env is deleted at entry, before any session exists, so
    // the Conversations exclusion must key off the provenance captured
    // at construction: a marked child's witness reports no evidence
    // (undefined) even though its ledger file is simply missing — a
    // wired witness would read that absence as an empty tail.
    const innerConfig = await setupSessionMocks('conversations-ledger-witness');
    Object.assign(innerConfig, {
      getCronScheduler: vi
        .fn()
        .mockReturnValue({ setSkipDurableFire: vi.fn() }),
      bindProjectMemoryToWorkspace: vi.fn(),
    });
    mockConfig.getProjectMemoryOwner = vi.fn().mockReturnValue({
      memoryBaseDir: '/tmp/project-memory',
    });
    const serveEnv = process.env[QWEN_CODE_SERVE_ENV];
    process.env[QWEN_CODE_SERVE_ENV] = '1';
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
      {
        privateParentCapability: 'expected-capability',
        conversationsRuntimeProvenance: true,
      },
    );
    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      await agent.initialize({
        clientCapabilities: {},
        _meta: {
          'qwen-code/private-parent-capability': 'expected-capability',
        },
      });

      await agent.newSession({ cwd: '/tmp', mcpServers: [] });

      const witness = vi.mocked(Session).mock.calls[0]![12] as
        | (() => Promise<readonly unknown[] | undefined>)
        | undefined;
      expect(witness).toBeTypeOf('function');
      expect(await witness!()).toBeUndefined();
    } finally {
      if (serveEnv === undefined) {
        delete process.env[QWEN_CODE_SERVE_ENV];
      } else {
        process.env[QWEN_CODE_SERVE_ENV] = serveEnv;
      }
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
