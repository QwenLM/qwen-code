/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider actions.listPending responseFailureCode', () => {
  it('propagates responseFailureCode on requested permission and question actions and omits it when absent', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        data: [
          {
            actionId: 'tool_approval_settling',
            sessionId: 'session-1',
            turnId: 'turn-1',
            kind: 'permission',
            source: { kind: 'tool_call', id: 'call-1' },
            state: 'requested',
            inputRevision: 1,
            policyRevision: 'hosted-tool-approval/1',
            createdAt: 1,
            expiresAt: 600_001,
            toolName: 'write_file',
            functionCallId: 'call-1',
            options: [
              { id: 'allow', label: 'Allow' },
              { id: 'deny', label: 'Deny' },
            ],
          },
          {
            actionId: 'tool_approval_failed',
            sessionId: 'session-1',
            turnId: 'turn-1',
            kind: 'permission',
            source: { kind: 'tool_call', id: 'call-2' },
            state: 'requested',
            inputRevision: 1,
            policyRevision: 'hosted-tool-approval/1',
            createdAt: 2,
            expiresAt: 600_002,
            toolName: 'write_file',
            functionCallId: 'call-2',
            responseFailureCode: 'action_response_delivery_failed',
            options: [
              { id: 'allow', label: 'Allow' },
              { id: 'deny', label: 'Deny' },
            ],
          },
          {
            actionId: 'tool_approval_question_expired',
            sessionId: 'session-1',
            kind: 'question',
            source: { kind: 'tool_call', id: 'call-3' },
            state: 'requested',
            inputRevision: 1,
            policyRevision: 'hosted-user-question/1',
            createdAt: 3,
            expiresAt: 600_003,
            toolName: 'ask_user_question',
            functionCallId: 'call-3',
            responseFailureCode: 'action_response_decision_expired',
            questions: [
              {
                id: 'q1',
                prompt: 'Continue?',
                required: true,
                multiple: false,
                allowText: false,
                options: [{ id: 'yes', label: 'Yes' }],
              },
            ],
          },
        ],
        hasMore: false,
      }),
    );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });

    const pending = await provider.actions!.listPending('session-1', {
      clientId: 'client-1',
    });

    expect(pending).toHaveLength(3);
    expect('responseFailureCode' in pending[0]).toBe(false);
    expect(pending[1]).toMatchObject({
      actionId: 'tool_approval_failed',
      responseFailureCode: 'action_response_delivery_failed',
    });
    expect(pending[2]).toMatchObject({
      actionId: 'tool_approval_question_expired',
      kind: 'question',
      responseFailureCode: 'action_response_decision_expired',
    });
  });
});
