// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type {
  ManagedAgentProvider,
  ManagedModelPreferencesSnapshot,
} from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';

let editor: ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>;
vi.mock('../ChatEditor', () => ({
  ChatEditor: (props: typeof editor) => {
    editor = props;
    return null;
  },
}));

const models: ManagedModelPreferencesSnapshot['models'] = [
  { modelId: 'a', label: 'A', reasoningEfforts: ['low'] },
  { modelId: 'b', label: 'B', reasoningEfforts: ['high'] },
];
const user = { modelId: 'a', reasoningEffort: 'low' } as const;
const workspace = { modelId: 'b', reasoningEffort: 'high' } as const;
const query =
  vi.fn<NonNullable<ManagedAgentProvider['modelPreferences']>['query']>();
const create = vi.fn();
const onCreated = vi.fn();
const getSession = vi.fn();
const workspaces = ['one', 'two'].map((workspaceId) => ({
  workspaceId,
  displayName: workspaceId,
  state: 'active',
  canCreateSession: true,
}));
const binding = {
  agentId: 'qwen-code',
  list: async () => ({
    supported: true,
    data: workspaces,
    supportsApprovalModeSelection: true,
  }),
  get: async (id: string) =>
    workspaces.find((item) => item.workspaceId === id)!,
  getSessionOptions: async () => ({
    approvalMode: 'default' as const,
    availableApprovalModes: ['default' as const],
    modelSelectionSupported: true,
    reasoningEffortSupported: true,
  }),
  createEmpty: create,
};
const provider: ManagedAgentProvider = {
  storageKey: 'preferences',
  canCancel: false,
  modelPreferences: { query, update: vi.fn() },
  workspaceBinding: { ...binding, createSession: create },
  getSession,
  listSessions: vi.fn(),
  getTranscript: vi.fn(),
  createSession: vi.fn(),
  submitPrompt: vi.fn(),
  cancel: vi.fn(),
  queryCancelOperation: vi.fn(),
  subscribeEvents: vi.fn(),
};
let root: Root;
let container: HTMLDivElement;
async function render(
  workspaceId = 'one',
  interactive = true,
  host = provider,
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WorkspaceBindingCreator
          provider={host}
          workspaceId={workspaceId}
          clientId="client"
          onCreated={onCreated}
          interactive={interactive}
        />
      </I18nProvider>,
    ),
  );
}
async function send() {
  await act(async () => {
    editor.onSubmit('hello', undefined, undefined, vi.fn());
  });
}

describe('Managed creation defaults', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.resetAllMocks();
    query.mockResolvedValue({ models, user, workspace });
    create.mockResolvedValue({ sessionId: 'session' });
    getSession.mockResolvedValue({
      sessionId: 'session',
      agentId: binding.agentId,
      initialApprovalMode: 'default',
      modelSelection: workspace,
      workspace: { workspaceId: 'one', cwdRelative: '.' },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('uses the entire workspace selection for empty sessions', async () => {
    await render('one', true, { ...provider, workspaceBinding: binding });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[type="submit"]')!
        .click(),
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining(workspace),
      expect.anything(),
    );
    expect(onCreated).toHaveBeenCalledWith('session', 'one');
  });

  it('freezes the requested model and effort across remount and retry', async () => {
    create.mockRejectedValueOnce(new Error('unknown'));
    await render();
    await send();
    const [request, command] = create.mock.calls[0];
    expect(request).toMatchObject({ ...workspace, text: 'hello' });
    await act(async () => root.unmount());
    query.mockResolvedValue({ models, user });
    root = createRoot(container);
    await render();
    await send();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith(
      request,
      expect.objectContaining({ idempotencyKey: command.idempotencyKey }),
    );
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it('ignores a previous workspace response, waiting for the new selection and skipping unavailable pairs', async () => {
    const stale = Promise.withResolvers<ManagedModelPreferencesSnapshot>();
    query.mockReturnValueOnce(stale.promise).mockResolvedValue({
      models,
      user,
      workspace: { ...workspace, reasoningEffort: 'low' },
    });
    await render();
    await send();
    expect(create).not.toHaveBeenCalled();
    await render('two');
    expect(query).toHaveBeenLastCalledWith(
      { workspaceId: 'two' },
      expect.anything(),
    );
    await act(async () => stale.resolve({ models, workspace }));
    expect(editor.currentModel).toBe('a');
    await send();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ ...user, workspaceId: 'two' }),
      expect.anything(),
    );
  });

  it('refreshes on return from settings without overriding a manual selection or carrying effort', async () => {
    query.mockResolvedValueOnce({ models, user });
    await render();
    expect(editor.currentModel).toBe('a');
    await render('one', false);
    await render();
    expect(editor.currentModel).toBe('b');
    await act(async () => editor.onSelectModel!('a'));
    await render('one', false);
    await render();
    await send();
    expect(create.mock.calls[0][0].modelId).toBe('a');
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  it('refreshes on save while mounted, discarding old requests without a same-agent query loop', async () => {
    const stale = Promise.withResolvers<ManagedModelPreferencesSnapshot>();
    query.mockReturnValueOnce(stale.promise);
    const unsubscribe = vi.fn();
    const subscribe = vi.fn((_listener: () => void) => unsubscribe);
    const host = {
      ...provider,
      modelPreferences: { ...provider.modelPreferences!, subscribe },
      workspaceBinding: {
        ...provider.workspaceBinding!,
        modelPresets: models.map(({ modelId, label }) => ({
          modelId,
          label,
          agentId: binding.agentId,
        })),
      },
    };
    await render('one', true, host);
    const refresh = subscribe.mock.calls[0][0];
    await act(async () => refresh());
    await act(async () => stale.resolve({ models, user }));
    expect(editor.currentModel).toBe('b');
    await act(async () => editor.onSelectModel!('a'));
    expect(query).toHaveBeenCalledTimes(2);
    expect(subscribe).toHaveBeenCalledOnce();
    await act(async () => refresh());
    expect(editor.currentModel).toBe('a');
    await render('one', false, host);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('keeps the host default when an older server rejects the query', async () => {
    query.mockRejectedValue(new Error('404'));
    await render();
    await send();
    expect(create.mock.calls[0][0]).not.toHaveProperty('modelId');
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });
});
