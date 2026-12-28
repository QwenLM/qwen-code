import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider host model catalog options', () => {
  it('preserves contextWindowSize on session-models/query and models list on session-options/query', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          models: [
            {
              modelId: 'model-a-128k',
              label: 'Model A (128K)',
              contextWindowSize: 128_000,
              reasoningEfforts: ['low', 'high'],
            },
            {
              modelId: 'model-b-32k',
              label: 'Model B (32K)',
              contextWindowSize: 32_768,
            },
          ],
          modelSelection: {
            modelId: 'model-a-128k',
            revision: 1,
          },
          supported: true,
          reasoningEffortSupported: true,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          approvalMode: 'default',
          availableApprovalModes: ['default', 'yolo'],
          modelSelectionSupported: true,
          reasoningEffortSupported: true,
          models: [
            {
              modelId: 'model-a-128k',
              label: 'Model A (128K)',
              contextWindowSize: 128_000,
            },
          ],
        }),
      );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      productScope: 'tenant:actor',
      enableWorkspaceBinding: true,
      fetch: fetchImpl,
    });

    expect(
      await provider.modelChange!.queryOptions('s', { clientId: 'c' }),
    ).toEqual({
      models: [
        {
          modelId: 'model-a-128k',
          label: 'Model A (128K)',
          contextWindowSize: 128_000,
          reasoningEfforts: ['low', 'high'],
        },
        {
          modelId: 'model-b-32k',
          label: 'Model B (32K)',
          contextWindowSize: 32_768,
        },
      ],
      modelSelection: {
        modelId: 'model-a-128k',
        revision: 1,
      },
      supported: true,
      reasoningEffortSupported: true,
    });

    const sessionOptions = await provider.workspaceBinding!.getSessionOptions!(
      'qwen-code',
      { clientId: 'c' },
    );
    expect(sessionOptions.models).toEqual([
      {
        modelId: 'model-a-128k',
        label: 'Model A (128K)',
        contextWindowSize: 128_000,
      },
    ]);
  });

  it.each([0, -32_768, 1.5, '32768', Number.MAX_SAFE_INTEGER + 1])(
    'rejects malformed contextWindowSize=%p in session-models/query',
    async (badWindow) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
        jsonResponse({
          models: [
            {
              modelId: 'model-a',
              label: 'Model A',
              contextWindowSize: badWindow,
            },
          ],
          modelSelection: { revision: 0 },
          supported: true,
        }),
      );
      const provider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        productScope: 'tenant:actor',
        fetch: fetchImpl,
      });

      await expect(
        provider.modelChange!.queryOptions('s', { clientId: 'c' }),
      ).rejects.toThrow('Invalid Session model options');
    },
  );
});
