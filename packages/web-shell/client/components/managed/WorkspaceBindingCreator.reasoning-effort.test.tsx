/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import {
  act,
  forwardRef,
  useImperativeHandle,
  type ComponentProps,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';

const editorMocks = vi.hoisted(() => ({
  props: undefined as
    | ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    | undefined,
  clear: vi.fn(),
  setText: vi.fn(),
  getText: vi.fn(() => ''),
}));

vi.mock('../ChatEditor', () => ({
  ChatEditor: forwardRef<
    EditorHandle,
    ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
  >((props, ref) => {
    editorMocks.props = props;
    useImperativeHandle(
      ref,
      () =>
        ({
          clear: editorMocks.clear,
          setText: editorMocks.setText,
          getText: editorMocks.getText,
        }) as EditorHandle,
    );
    return <div data-testid="shared-editor" />;
  }),
}));

const workspace = {
  workspaceId: 'ws-a',
  displayName: 'A',
  state: 'active',
  canCreateSession: true,
};

function makeProvider() {
  const createSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
  const getSession = vi.fn().mockImplementation(async () => {
    const lastCall = createSession.mock.calls.at(-1)?.[0];
    return {
      sessionId: 'session-1',
      agentId: 'qwen-code',
      approvalMode: 'default',
      initialApprovalMode: 'default',
      modelSelection: lastCall?.modelId
        ? {
            modelId: lastCall.modelId,
            revision: 1,
            ...(lastCall.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: lastCall.reasoningEffort }),
          }
        : { revision: 0 },
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    };
  });
  const provider: ManagedAgentProvider = {
    storageKey: 'host:scope:qwen-code:reasoning-v1',
    canCancel: false,
    workspaceBinding: {
      agentId: 'qwen-code',
      modelPresets: [],
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
        supportsApprovalModeSelection: true,
      }),
      get: vi.fn().mockResolvedValue(workspace),
      getSessionOptions: vi.fn().mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default', 'yolo'],
        modelSelectionSupported: true,
        reasoningEffortSupported: true,
        models: [
          {
            modelId: 'model-a',
            label: 'Model A',
            reasoningEfforts: ['low', 'medium', 'high'],
            reasoning: {
              canDisable: true,
              toggleOnly: false,
              defaultEffort: 'medium',
            },
          },
          {
            modelId: 'model-b',
            label: 'Model B',
            reasoning: { canDisable: true, toggleOnly: true },
          },
          {
            modelId: 'model-c',
            label: 'Model C',
            reasoningEfforts: ['low', 'high'],
            reasoning: {
              canDisable: false,
              toggleOnly: false,
              defaultEffort: 'high',
            },
          },
        ],
      }),
      createEmpty: vi.fn(),
      createSession,
    },
    listSessions: vi.fn(),
    getSession,
    getTranscript: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    async *subscribeEvents() {
      yield* [];
    },
  };
  return { provider, createSession };
}

describe('WorkspaceBindingCreator reasoning effort selection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    editorMocks.props = undefined;
    sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function flush() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  async function renderCreator(provider: ManagedAgentProvider) {
    const onCreated = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-1"
              onCreated={onCreated}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
    await act(flush);
    return { onCreated };
  }

  it('exposes reasoning controls for selected catalog models, preserves "none" across compatible switches, and sends it on creation', async () => {
    const { provider, createSession } = makeProvider();
    const { onCreated } = await renderCreator(provider);

    // Default agent preset has no catalog modelId, so reasoning controls are absent.
    expect(editorMocks.props?.reasoning).toBeUndefined();
    expect(editorMocks.props?.availableModels).toMatchObject([
      { id: 'agent:qwen-code', label: 'Server default model' },
      {
        id: 'model:qwen-code:model-a',
        label: 'Model A',
        reasoningPreview: {
          enabled: true,
          effort: 'medium',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      },
      {
        id: 'model:qwen-code:model-b',
        label: 'Model B',
        reasoningPreview: {
          enabled: true,
          effort: 'default',
          efforts: [],
        },
      },
      {
        id: 'model:qwen-code:model-c',
        label: 'Model C',
        reasoningPreview: {
          enabled: true,
          effort: 'high',
          efforts: ['low', 'high'],
          defaultEffort: 'high',
          canDisable: false,
        },
      },
    ]);

    // Select Model A and turn thinking off ("none").
    await act(async () => {
      expect(
        editorMocks.props?.onSelectModel?.('model:qwen-code:model-a'),
      ).toBe(true);
    });
    expect(editorMocks.props?.reasoning).toEqual({
      enabled: true,
      effort: 'medium',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
    await act(async () => {
      expect(editorMocks.props?.onSelectReasoningEffort?.('none')).toBe(true);
    });
    expect(editorMocks.props?.reasoning?.enabled).toBe(false);

    // Switch to Model B (canDisable: true) — "none" stays selected.
    await act(async () => {
      expect(
        editorMocks.props?.onSelectModel?.('model:qwen-code:model-b'),
      ).toBe(true);
    });
    expect(editorMocks.props?.reasoning).toEqual({
      enabled: false,
      effort: 'default',
      efforts: [],
    });

    // Submit initial prompt and verify createSession receives reasoningEffort: "none".
    await act(async () => {
      editorMocks.props?.onSubmit?.('Hello', undefined, undefined, vi.fn());
    });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'qwen-code',
        modelId: 'model-b',
        reasoningEffort: 'none',
      }),
      expect.anything(),
    );
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it('drops "none" when switching to a mandatory-thinking model or Default before creating', async () => {
    const { provider, createSession } = makeProvider();
    await renderCreator(provider);

    await act(async () => {
      editorMocks.props?.onSelectModel?.('model:qwen-code:model-a');
    });
    await act(async () => {
      editorMocks.props?.onSelectReasoningEffort?.('none');
    });
    expect(editorMocks.props?.reasoning?.enabled).toBe(false);

    // Switching to mandatory-thinking Model C clears "none".
    await act(async () => {
      editorMocks.props?.onSelectModel?.('model:qwen-code:model-c');
    });
    expect(editorMocks.props?.reasoning).toEqual({
      enabled: true,
      effort: 'high',
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      canDisable: false,
    });
    expect(editorMocks.props?.onSelectReasoningEffort?.('none')).toBe(false);

    await act(async () => {
      editorMocks.props?.onSubmit?.('Hello', undefined, undefined, vi.fn());
    });
    expect(createSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ reasoningEffort: expect.anything() }),
      expect.anything(),
    );
  });

  it('restores pending reasoningEffort from storage and verifies it on session read-back', async () => {
    const { provider, createSession } = makeProvider();
    const pendingKey = `qwen-managed-workspace-create:${provider.storageKey}`;
    sessionStorage.setItem(
      pendingKey,
      JSON.stringify({
        agentId: 'qwen-code',
        modelId: 'model-a',
        reasoningEffort: 'none',
        workspaceId: 'ws-a',
        cwdRelative: '.',
        input: [{ type: 'input_text', text: 'Retry me' }],
        clientId: 'client-1',
        idempotencyKey: 'idem-retry-1',
      }),
    );
    // Simulate a server that drops reasoningEffort on read-back so verification fails first.
    vi.mocked(provider.getSession).mockResolvedValueOnce({
      sessionId: 'session-1',
      agentId: 'qwen-code',
      approvalMode: 'default',
      initialApprovalMode: 'default',
      modelSelection: { modelId: 'model-a', revision: 1 },
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    } as Awaited<ReturnType<ManagedAgentProvider['getSession']>>);

    const { onCreated } = await renderCreator(provider);

    // Displayed reasoning reflects the restored pending attempt ("none").
    expect(editorMocks.props?.reasoning).toEqual({
      enabled: false,
      effort: 'medium',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });

    const retryButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Retry'),
    );
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton!.click();
      await flush();
    });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'qwen-code',
        modelId: 'model-a',
        reasoningEffort: 'none',
      }),
      expect.anything(),
    );
    // Read-back missed reasoningEffort: "none", so creation must not succeed yet.
    expect(onCreated).not.toHaveBeenCalled();

    // Retry read-back now returns reasoningEffort: "none" and succeeds.
    const retryReadButton = Array.from(
      container.querySelectorAll('button'),
    ).find((button) => button.textContent?.includes('Retry'));
    expect(retryReadButton).toBeDefined();
    await act(async () => {
      retryReadButton!.click();
      await flush();
    });
    expect(onCreated).toHaveBeenCalledWith('session-1', 'ws-a');
  });
});
