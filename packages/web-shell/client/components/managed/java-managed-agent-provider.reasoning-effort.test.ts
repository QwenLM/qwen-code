import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider reasoning effort', () => {
  it('parses reasoningEfforts, reasoningEffortSupported, and selection reasoningEffort and forwards changes', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          models: [
            {
              modelId: 'gpt-5.4',
              label: 'GPT 5.4',
              reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            },
            { modelId: 'qwen3.5-plus', label: 'Qwen 3.5 Plus' },
          ],
          modelSelection: {
            modelId: 'gpt-5.4',
            revision: 1,
            reasoningEffort: 'high',
          },
          supported: true,
          reasoningEffortSupported: true,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          sessionId: 's',
          modelSelection: {
            modelId: 'gpt-5.4',
            revision: 2,
            reasoningEffort: 'xhigh',
          },
          replayed: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          sessionId: 's',
          modelSelection: {
            modelId: 'gpt-5.4',
            revision: 3,
          },
          replayed: false,
        }),
      );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });

    expect(
      await provider.modelChange!.queryOptions('s', { clientId: 'c' }),
    ).toEqual({
      models: [
        {
          modelId: 'gpt-5.4',
          label: 'GPT 5.4',
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        },
        { modelId: 'qwen3.5-plus', label: 'Qwen 3.5 Plus' },
      ],
      modelSelection: {
        modelId: 'gpt-5.4',
        revision: 1,
        reasoningEffort: 'high',
      },
      supported: true,
      reasoningEffortSupported: true,
    });

    expect(
      await provider.modelChange!.submit(
        's',
        { modelId: 'gpt-5.4', expectedRevision: 1, reasoningEffort: 'xhigh' },
        { clientId: 'c', idempotencyKey: 'k1' },
      ),
    ).toEqual({
      sessionId: 's',
      modelSelection: {
        modelId: 'gpt-5.4',
        revision: 2,
        reasoningEffort: 'xhigh',
      },
      replayed: false,
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toMatchObject({
      sessionId: 's',
      modelId: 'gpt-5.4',
      expectedRevision: 1,
      reasoningEffort: 'xhigh',
      idempotencyKey: 'k1',
    });

    expect(
      await provider.modelChange!.submit(
        's',
        { modelId: 'gpt-5.4', expectedRevision: 2 },
        { clientId: 'c', idempotencyKey: 'k2' },
      ),
    ).toEqual({
      sessionId: 's',
      modelSelection: { modelId: 'gpt-5.4', revision: 3 },
      replayed: false,
    });
    expect(
      JSON.parse(String(fetchImpl.mock.calls[2][1]?.body)),
    ).not.toHaveProperty('reasoningEffort');
  });

  it('reads back a selection with thinking turned off that no model option offers', async () => {
    const options = {
      models: [],
      modelSelection: { modelId: 'A', revision: 1, reasoningEffort: 'none' },
      supported: false,
    };
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(options)),
    });
    expect(
      await provider.modelChange!.queryOptions('s', { clientId: 'c' }),
    ).toMatchObject(options);
  });

  it('forwards a declared model and turns its thinking off', async () => {
    const options = {
      models: [
        {
          modelId: 'tiered',
          label: 'Tiered',
          reasoningEfforts: ['low', 'high'],
          reasoning: {
            canDisable: true,
            toggleOnly: false,
            defaultEffort: 'high',
          },
        },
        {
          modelId: 'always',
          label: 'Always',
          reasoning: { canDisable: false, toggleOnly: true },
        },
      ],
      modelSelection: { modelId: 'tiered', revision: 1 },
      supported: true,
      reasoningEffortSupported: true,
    };
    const changed = {
      sessionId: 's',
      modelSelection: {
        modelId: 'tiered',
        revision: 2,
        reasoningEffort: 'none',
      },
      replayed: false,
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(options))
      .mockResolvedValueOnce(jsonResponse(changed));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: fetchImpl,
    });
    expect(
      await provider.modelChange!.queryOptions('s', { clientId: 'c' }),
    ).toEqual(options);
    expect(
      await provider.modelChange!.submit(
        's',
        { modelId: 'tiered', expectedRevision: 1, reasoningEffort: 'none' },
        { clientId: 'c', idempotencyKey: 'k' },
      ),
    ).toEqual(changed);
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toMatchObject({
      modelId: 'tiered',
      reasoningEffort: 'none',
    });
  });

  it.each([
    ...[
      null,
      { canDisable: true },
      { canDisable: 'yes', toggleOnly: false },
      { canDisable: true, toggleOnly: false, defaultEffort: 'none' },
    ].map((reasoning) => ({
      models: [{ modelId: 'A', label: 'A', reasoning }],
      modelSelection: { revision: 0 },
      supported: true,
    })),
    {
      models: [{ modelId: 'A', label: 'A', reasoningEfforts: ['invalid'] }],
      modelSelection: { revision: 0 },
      supported: true,
    },
    {
      models: [{ modelId: 'A', label: 'A', reasoningEfforts: ['none'] }],
      modelSelection: { revision: 0 },
      supported: true,
    },
    {
      models: [{ modelId: 'A', label: 'A', reasoningEfforts: ['low', 'low'] }],
      modelSelection: { revision: 0 },
      supported: true,
    },
    {
      models: [{ modelId: 'A', label: 'A' }],
      modelSelection: { modelId: 'A', revision: 1, reasoningEffort: 'extreme' },
      supported: true,
    },
    {
      models: [{ modelId: 'A', label: 'A' }],
      modelSelection: { revision: 0, reasoningEffort: 'low' },
      supported: true,
    },
    {
      models: [{ modelId: 'A', label: 'A' }],
      modelSelection: { revision: 0, reasoningEffort: 'none' },
      supported: true,
    },
    {
      models: [{ modelId: 'A', label: 'A' }],
      modelSelection: { revision: 0 },
      supported: true,
      reasoningEffortSupported: 'yes',
    },
  ])('rejects malformed reasoning effort options (%j)', async (response) => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(response)),
    });
    await expect(
      provider.modelChange!.queryOptions('s', { clientId: 'c' }),
    ).rejects.toThrow('Invalid Session model options');
  });

  it('rejects a change response whose reasoningEffort disagrees with the submitted request', async () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          sessionId: 's',
          modelSelection: {
            modelId: 'gpt-5.4',
            revision: 2,
            reasoningEffort: 'low',
          },
          replayed: false,
        }),
      ),
    });
    await expect(
      provider.modelChange!.submit(
        's',
        { modelId: 'gpt-5.4', expectedRevision: 1, reasoningEffort: 'high' },
        { clientId: 'c', idempotencyKey: 'k' },
      ),
    ).rejects.toThrow('Model change identity mismatch');
  });

  it('forwards reasoningEffortSupported from session-options and reasoningEffort on workspace creation', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          approvalMode: 'default',
          availableApprovalModes: ['default', 'yolo'],
          planModeSupported: false,
          inputAttachments: false,
          skillsSupported: false,
          modelSelectionSupported: true,
          reasoningEffortSupported: true,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ sessionId: 's-created' }));
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });
    const options = await provider.workspaceBinding!.getSessionOptions!(
      'qwen-code',
      {
        clientId: 'c',
      },
    );
    expect(options.reasoningEffortSupported).toBe(true);
    await provider.workspaceBinding!.createEmpty(
      {
        agentId: 'qwen-code',
        workspaceId: 'ws',
        cwdRelative: '.',
        modelId: 'gpt-5.4',
        reasoningEffort: 'high',
      },
      { clientId: 'c', idempotencyKey: 'k-create' },
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toMatchObject({
      agentId: 'qwen-code',
      modelId: 'gpt-5.4',
      reasoningEffort: 'high',
      idempotencyKey: 'k-create',
    });
  });
});
