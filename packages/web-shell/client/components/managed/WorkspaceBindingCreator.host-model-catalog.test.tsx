// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import { managedModelKey } from './use-managed-creation-model';
const k = (agentId: string, modelId?: string) =>
  managedModelKey({ agentId, modelId });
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
function makeProvider(overrides?: {
  modelPresets?: NonNullable<
    ManagedAgentProvider['workspaceBinding']
  >['modelPresets'];
  getSessionOptions?: NonNullable<
    ManagedAgentProvider['workspaceBinding']
  >['getSessionOptions'];
  createSession?: NonNullable<
    ManagedAgentProvider['workspaceBinding']
  >['createSession'];
  getSession?: ManagedAgentProvider['getSession'];
  modelPreferences?: ManagedAgentProvider['modelPreferences'];
}): ManagedAgentProvider {
  return {
    ...(overrides?.modelPreferences
      ? { modelPreferences: overrides.modelPreferences }
      : {}),
    storageKey: 'host:scope:qwen-code:workspace-v1',
    canCancel: false,
    workspaceBinding: {
      agentId: 'qwen-code',
      modelPresets: overrides?.modelPresets ?? [],
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
        supportsApprovalModeSelection: true,
      }),
      get: vi.fn().mockResolvedValue(workspace),
      getSessionOptions:
        overrides?.getSessionOptions ??
        vi.fn().mockResolvedValue({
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
        }),
      createEmpty: vi.fn(),
      createSession:
        overrides?.createSession ??
        vi.fn().mockResolvedValue({ sessionId: 'session-1' }),
    },
    listSessions: vi.fn(),
    getSession:
      overrides?.getSession ??
      vi.fn().mockResolvedValue({
        sessionId: 'session-1',
        agentId: 'qwen-code',
        approvalMode: 'default',
        initialApprovalMode: 'default',
        modelSelection: { modelId: 'model-b-32k', revision: 1 },
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      }),
    getTranscript: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    async *subscribeEvents() {
      yield* [];
    },
  };
}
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
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }
  async function renderCreator(
    provider: ManagedAgentProvider,
    onCreated = vi.fn(),
  ) {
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
    return onCreated;
  }
  it('populates availableModels from session-options/query catalog when boot modelPresets is empty', async () => {
    const createSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
    const provider = makeProvider({ createSession });
    const onCreated = await renderCreator(provider);
    const ma = k('qwen-code', 'model-a-128k');
    const mb = k('qwen-code', 'model-b-32k');
    expect(editorMocks.props?.availableModels).toEqual([
      expect.objectContaining({ id: k('qwen-code') }),
      { id: ma, hostModelId: 'model-a-128k', label: 'Model A (128K)' },
      { id: mb, hostModelId: 'model-b-32k', label: 'Model B (32K)' },
    ]);
    await act(async () => {
      editorMocks.props!.onSelectModel!(mb);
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
  it('reconciles selectedModel when live catalog replaces a withdrawn boot modelPreset', async () => {
    const createSession = vi.fn().mockResolvedValue({ sessionId: 'session-1' });
    const getSession = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      agentId: 'qwen-code',
      approvalMode: 'default',
      initialApprovalMode: 'default',
      modelSelection: { modelId: 'model-a-128k', revision: 1 },
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    const provider = makeProvider({
      modelPresets: [
        { agentId: 'qwen-code', modelId: 'boot-only', label: 'Boot Only' },
      ],
      createSession,
      getSession,
    });
    const onCreated = await renderCreator(provider);
    expect(editorMocks.props?.currentModel).toBe(
      k('qwen-code', 'model-a-128k'),
    );
    await act(async () => {
      await editorMocks.props!.onSubmit!('Submit after reconcile');
      await flush();
    });
    await act(flush);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'qwen-code',
        modelId: 'model-a-128k',
      }),
      expect.any(Object),
    );
    expect(onCreated).toHaveBeenCalledWith('session-1', 'ws-a');
  });
  it('keeps namespaced catalog models that reuse default or other-agent ids', async () => {
    const createSession = vi.fn().mockResolvedValue({ sessionId: 'session-2' });
    const getSession = vi.fn().mockResolvedValue({
      sessionId: 'session-2',
      agentId: 'other-agent',
      approvalMode: 'default',
      initialApprovalMode: 'default',
      modelSelection: { modelId: 'shared-id', revision: 1 },
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    const provider = makeProvider({
      modelPresets: [
        { agentId: 'qwen-code', label: 'Default' },
        { agentId: 'other-agent', modelId: 'shared-id', label: 'Other Agent' },
      ],
      getSessionOptions: vi.fn().mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: true,
        models: [
          { modelId: 'qwen-code', label: 'Colliding Default' },
          { modelId: 'shared-id', label: 'Colliding Other' },
          { modelId: 'model-c', label: 'Model C' },
        ],
      }),
      createSession,
      getSession,
    });
    await renderCreator(provider);
    const ids = editorMocks.props!.availableModels!.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      k('qwen-code'),
      k('qwen-code', 'qwen-code'),
      k('qwen-code', 'shared-id'),
      k('qwen-code', 'model-c'),
      k('other-agent', 'shared-id'),
    ]);
    await act(async () => {
      editorMocks.props!.onSelectModel!(k('other-agent', 'shared-id'));
      await flush();
    });
    await act(async () => {
      await editorMocks.props!.onSubmit!('Use other agent');
      await flush();
    });
    await act(flush);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'other-agent',
        modelId: 'shared-id',
      }),
      expect.any(Object),
    );
  });
  it('refreshes options when creation fails with 400 unsupported_model and discovers catalog when starting on another agent', async () => {
    const getSessionOptions = vi
      .fn()
      .mockResolvedValueOnce({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: true,
        models: [
          { modelId: 'model-a', label: 'Model A' },
          { modelId: 'model-stale', label: 'Model Stale' },
        ],
      })
      .mockResolvedValueOnce({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: true,
        models: [{ modelId: 'model-a', label: 'Model A' }],
      });
    const createSession = vi
      .fn()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          400,
          'unsupported_model',
          'Model removed',
        ),
      );
    const queryPreferences = vi
      .fn<NonNullable<ManagedAgentProvider['modelPreferences']>['query']>()
      .mockResolvedValueOnce({
        models: [
          { modelId: 'model-a', label: 'Model A' },
          { modelId: 'model-stale', label: 'Model Stale' },
        ],
        user: { modelId: 'model-a' },
      })
      .mockResolvedValueOnce({
        models: [{ modelId: 'model-a', label: 'Model A' }],
        user: { modelId: 'model-a' },
      });
    const provider = makeProvider({
      getSessionOptions,
      createSession,
      modelPreferences: { query: queryPreferences, update: vi.fn() },
    });
    await renderCreator(provider);
    await act(async () => {
      editorMocks.props!.onSelectModel!(k('qwen-code', 'model-stale'));
      await flush();
    });
    await act(async () => {
      await editorMocks.props!.onSubmit!('Run stale');
      await flush();
    });
    await act(flush);
    expect(getSessionOptions).toHaveBeenCalledTimes(2);
    expect(queryPreferences).toHaveBeenCalledTimes(2);
    expect(editorMocks.props?.availableModels?.map((m) => m.id)).toEqual([
      k('qwen-code'),
      k('qwen-code', 'model-a'),
    ]);
    // Clean unmount + render with initial preset on another agent.
    await act(async () => root.unmount());
    root = createRoot(container);
    const otherAgentOptions = vi
      .fn()
      .mockImplementation(async (agent: string) => ({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: agent === 'qwen-code',
        models:
          agent === 'qwen-code'
            ? [{ modelId: 'model-live', label: 'Live Catalog' }]
            : [],
      }));
    await renderCreator(
      makeProvider({
        modelPresets: [{ agentId: 'agent-a', label: 'Agent A' }],
        getSessionOptions: otherAgentOptions,
      }),
    );
    expect(otherAgentOptions).toHaveBeenCalledWith(
      'qwen-code',
      expect.any(Object),
    );
    expect(editorMocks.props?.availableModels?.map((m) => m.id)).toContain(
      k('qwen-code', 'model-live'),
    );
  });
  it('rejects malformed options.models with duplicate modelIds or blank labels', async () => {
    const provider = makeProvider({
      getSessionOptions: vi.fn().mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: true,
        models: [
          { modelId: 'dup', label: 'One' },
          { modelId: 'dup', label: 'Two' },
        ],
      }),
    });
    await renderCreator(provider);
    expect(container.textContent).toContain('unsupported approval modes');
    await act(async () => root.unmount());
    root = createRoot(container);
    const blankLabelProvider = makeProvider({
      getSessionOptions: vi.fn().mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: true,
        models: [{ modelId: 'x', label: '   ' }],
      }),
    });
    await renderCreator(blankLabelProvider);
    expect(container.textContent).toContain('unsupported approval modes');
  });
  it('suppresses revoked boot modelPresets when live session-options reports an authoritative empty catalog', async () => {
    const createSession = vi.fn().mockResolvedValue({ sessionId: 'session-3' });
    const getSession = vi.fn().mockResolvedValue({
      sessionId: 'session-3',
      agentId: 'qwen-code',
      approvalMode: 'default',
      initialApprovalMode: 'default',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    const provider = makeProvider({
      modelPresets: [
        { agentId: 'qwen-code', modelId: 'boot-revoked', label: 'Revoked' },
      ],
      getSessionOptions: vi.fn().mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: false,
        models: [],
      }),
      createSession,
      getSession,
    });
    await renderCreator(provider);
    expect(editorMocks.props?.availableModels?.map((m) => m.id)).toEqual([
      k('qwen-code'),
    ]);
    await act(async () => {
      await editorMocks.props!.onSubmit!('Use server default');
      await flush();
    });
    await act(flush);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0]?.[0]).toMatchObject({
      agentId: 'qwen-code',
      text: 'Use server default',
    });
    expect(createSession.mock.calls[0]?.[0]).not.toHaveProperty('modelId');
  });
});
