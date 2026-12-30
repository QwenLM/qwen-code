import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider askUserQuestionEnabled', () => {
  it('forwards askUserQuestionEnabled on workspace and unbound creation and omits it when unset', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ sessionId: 's-ws-disabled', turnId: 't-1' }),
      )
      .mockResolvedValueOnce(jsonResponse({ sessionId: 's-ws-empty-disabled' }))
      .mockResolvedValueOnce(jsonResponse({ sessionId: 's-ws-default' }))
      .mockResolvedValueOnce(
        jsonResponse({ sessionId: 's-unbound-disabled', turnId: 't-2' }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
      enableWorkspaceBinding: true,
      productScope: 'test-scope',
    });
    const command = {
      clientId: 'client-1',
      idempotencyKey: 'idem-1',
      signal: new AbortController().signal,
    };

    await provider.workspaceBinding!.createSession!(
      {
        agentId: 'qwen-code',
        workspaceId: 'ws-1',
        cwdRelative: '.',
        text: 'generate unattended report',
        askUserQuestionEnabled: false,
      },
      command,
    );
    await provider.workspaceBinding!.createEmpty(
      {
        agentId: 'qwen-code',
        workspaceId: 'ws-1',
        cwdRelative: '.',
        askUserQuestionEnabled: false,
      },
      command,
    );
    await provider.workspaceBinding!.createEmpty(
      {
        agentId: 'qwen-code',
        workspaceId: 'ws-1',
        cwdRelative: '.',
      },
      command,
    );
    await provider.createSession(
      {
        text: 'unbound report',
        askUserQuestionEnabled: false,
      },
      command,
    );

    const bodies = fetchImpl.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(bodies[0]).toMatchObject({ askUserQuestionEnabled: false });
    expect(bodies[1]).toMatchObject({ askUserQuestionEnabled: false });
    expect(bodies[2]).not.toHaveProperty('askUserQuestionEnabled');
    expect(bodies[3]).toMatchObject({ askUserQuestionEnabled: false });
  });
});
