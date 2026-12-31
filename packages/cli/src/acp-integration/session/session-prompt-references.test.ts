/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  mockChat,
  mockConfig,
  mockClient,
  session,
  mockToolRegistry,
  firstSentMessage,
} from './__tests__/session-test-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import type { ReadSessionTool } from '../../runtime/session-references.js';

describe('ACP session references', () => {
  setupSessionTests();

  it('uses the daemon prompt ID to resolve and page a foreign reference', async () => {
    const sessionId = '1933f6ea-19cb-4dd7-a676-3d40f5786825';
    const promptId = 'daemon-prompt';
    const callerSessionId = 'test-session-id';
    const workspaceGeneration = 'source-generation';
    const method = 'qwen/control/session-reference';
    mockConfig.getSessionService().readSessionReferenceSource = vi.fn();
    mockClient.extMethod = vi.fn(async (name, params) => {
      if (name !== method) return { messages: [] };
      return params['workspaceGeneration']
        ? { text: 'older excerpt', truncated: false }
        : { workspaceGeneration };
    });
    let reader: ReadSessionTool | undefined;
    mockToolRegistry.registerTool.mockImplementation((tool) => {
      reader = tool;
    });
    mockToolRegistry.getTool.mockImplementation((name) =>
      name === 'read_session' ? reader : undefined,
    );
    let excerpt: unknown;
    mockChat.sendMessageStream = vi.fn(async () => {
      const result = await reader!
        .build({ session_id: sessionId, cursor: 'older' })
        .execute(new AbortController().signal);
      excerpt = result.llmContent;
      return createEmptyStream();
    });

    await session.prompt(
      {
        sessionId: callerSessionId,
        prompt: [{ type: 'text', text: `@session:${sessionId}` }],
      },
      { version: 1, sessionId: callerSessionId, promptId },
    );

    const request = { callerSessionId, promptId, sessionId };
    expect(mockClient.extMethod).toHaveBeenCalledWith(method, request);
    expect(mockClient.extMethod).toHaveBeenCalledWith(method, {
      ...request,
      workspaceGeneration,
      cursor: 'older',
    });
    expect(excerpt).toBe('older excerpt');
    expect(JSON.stringify(firstSentMessage())).not.toContain(
      workspaceGeneration,
    );
  });
});
