// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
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

vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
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
  };
});

const workspace = {
  workspaceId: 'ws-a',
  displayName: 'A',
  state: 'active',
  canCreateSession: true,
};

describe('WorkspaceBindingCreator dynamic host model catalog', () => {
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
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }

  it('populates availableModels from session-options/query catalog when boot modelPresets is empty', async () => {
    const createSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
    const getSession = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      agentId: 'qwen-code',
      approvalMode: 'default',
      initialApprovalMode: 'default',
      modelSelection: { modelId: 'model-b-32k', revision: 1 },
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    const getSessionOptions = vi.fn().mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default', 'yolo'],
      modelSelectionSupported: true,
      models: [
        {
          modelId: 'model-a-128k',
          label: 'Model A (128K)',
          contextWindowSize: 128_000,
        },
        {
          modelId: 'model-b-32k',
          label: 'Model B (32K)',
          contextWindowSize: 32_768,
        },
      ],
    });
    const onCreated = vi.fn();
    const provider: ManagedAgentProvider = {
      storageKey: 'host:scope:qwen-code:workspace-v1',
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
        getSessionOptions,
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

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-a"
              onCreated={onCreated}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
    await act(flush);

    expect(editorMocks.props?.availableModels).toEqual([
      expect.objectContaining({ id: 'qwen-code' }),
      { id: 'model-a-128k', label: 'Model A (128K)' },
      { id: 'model-b-32k', label: 'Model B (32K)' },
    ]);

    await act(async () => {
      editorMocks.props!.onSelectModel!('model-b-32k');
      await flush();
    });
    await act(async () => {
      await editorMocks.props!.onSubmit!('Run on dynamic model B');
      await flush();
    });
    await act(flush);

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'qwen-code',
        modelId: 'model-b-32k',
        text: 'Run on dynamic model B',
      }),
      expect.any(Object),
    );
    expect(onCreated).toHaveBeenCalledWith('session-1', 'ws-a');
  });
});
