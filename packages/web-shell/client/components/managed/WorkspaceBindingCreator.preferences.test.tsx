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
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { managedModelKey } from './use-managed-creation-model';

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
const keyA = managedModelKey({ agentId: 'qwen-code', modelId: 'a' });
const keyB = managedModelKey({ agentId: 'qwen-code', modelId: 'b' });
const fallbackKey = managedModelKey({ agentId: 'qwen-code' });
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
  extra: Partial<ComponentProps<typeof WorkspaceBindingCreator>> = {},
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
          {...extra}
        />
      </I18nProvider>,
    ),
  );
}
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
async function send() {
  await act(async () => {
    editor.onSubmit('hello', undefined, undefined, vi.fn());
  });
}
function alertText() {
  return Array.from(container.querySelectorAll('[role="alert"]'))
    .map((node) => node.textContent ?? '')
    .join(' | ');
}
async function reloadModels() {
  const button = Array.from(container.querySelectorAll('button')).find(
    (item) => item.textContent === 'Reload models',
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
  await flush();
}
function subscribableHost() {
  let listener: (() => void) | undefined;
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((next: () => void) => {
    listener = next;
    return unsubscribe;
  });
  return {
    host: {
      ...provider,
      modelPreferences: { ...provider.modelPreferences!, subscribe },
    },
    refresh: () => listener!(),
    unsubscribe,
  };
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
    await flush();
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
    await flush();
    await send();
    const [request, command] = create.mock.calls[0];
    expect(request).toMatchObject({ ...workspace, text: 'hello' });
    await act(async () => root.unmount());
    query.mockResolvedValue({ models, user });
    root = createRoot(container);
    await render();
    await flush();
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
    await flush();
    await send();
    expect(create).not.toHaveBeenCalled();
    await render('two');
    expect(query).toHaveBeenLastCalledWith(
      { workspaceId: 'two' },
      expect.anything(),
    );
    await act(async () => stale.resolve({ models, workspace }));
    await flush();
    expect(editor.currentModel).toBe(keyA);
    await send();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ ...user, workspaceId: 'two' }),
      expect.anything(),
    );
  });

  it('refreshes on return from settings without overriding a manual selection or carrying effort', async () => {
    query.mockResolvedValueOnce({ models, user });
    await render();
    await flush();
    expect(editor.currentModel).toBe(keyA);
    await render('one', false);
    await render();
    await flush();
    expect(editor.currentModel).toBe(keyB);
    await act(async () => editor.onSelectModel!(keyA));
    await render('one', false);
    await render();
    await flush();
    await send();
    expect(create.mock.calls[0][0].modelId).toBe('a');
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  it('refreshes on save while mounted, discarding old requests without a same-agent query loop', async () => {
    const stale = Promise.withResolvers<ManagedModelPreferencesSnapshot>();
    query.mockReturnValueOnce(stale.promise);
    const { host, refresh, unsubscribe } = subscribableHost();
    const withPresets = {
      ...host,
      workspaceBinding: {
        ...host.workspaceBinding!,
        modelPresets: models.map(({ modelId, label }) => ({
          modelId,
          label,
          agentId: binding.agentId,
        })),
      },
    };
    await render('one', true, withPresets);
    await act(async () => refresh());
    await act(async () => stale.resolve({ models, user }));
    await flush();
    expect(editor.currentModel).toBe(keyB);
    await act(async () => editor.onSelectModel!(keyA));
    expect(editor.currentModel).toBe(keyA);
    await act(async () => refresh());
    await flush();
    expect(editor.currentModel).toBe(keyA);
    await render('one', false, withPresets);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('keeps the host default when an older server rejects the query', async () => {
    query.mockRejectedValue(
      Object.assign(new Error('404'), { status: 404, code: 'not_found' }),
    );
    await render();
    await flush();
    expect(alertText()).toBe('');
    await send();
    expect(create.mock.calls[0][0]).not.toHaveProperty('modelId');
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  it('treats a coded workspace 404 as a failure instead of an unsupported server', async () => {
    query.mockRejectedValueOnce(
      Object.assign(new Error('missing'), {
        status: 404,
        code: 'workspace_not_found',
      }),
    );
    await render();
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    await send();
    expect(create).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ models, user, workspace });
    await reloadModels();
    expect(alertText()).toBe('');
    expect(editor.currentModel).toBe(keyB);
  });

  it('keeps the inherited effort when the shown model is picked again', async () => {
    await render('one', true);
    await flush();
    expect(editor.currentModel).toBe(keyB);
    await act(async () => editor.onSelectModel!(keyB));
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...workspace,
      workspaceId: 'one',
    });
  });

  it('keeps a manual model when a save-triggered refresh fails and clears the error on reload', async () => {
    const { host, refresh } = subscribableHost();
    query.mockResolvedValueOnce({ models, user });
    await render('one', true, host);
    await flush();
    expect(editor.currentModel).toBe(keyA);
    await act(async () => editor.onSelectModel!(keyB));
    expect(editor.currentModel).toBe(keyB);
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await act(async () => refresh());
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    expect(editor.currentModel).toBe(keyB);
    query.mockResolvedValueOnce({ models, user, workspace });
    await reloadModels();
    expect(alertText()).toBe('');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      modelId: 'b',
      workspaceId: 'one',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  describe.each([
    {
      action: 'saving a personal default',
      before: { models, user },
      request: { selection: workspace },
      after: { models, user: workspace },
      expected: workspace,
    },
    {
      action: 'resetting a workspace override',
      before: { models, user, workspace },
      request: { workspaceId: 'one' },
      after: { models, user },
      expected: user,
    },
    {
      action: 'saving a personal default under a workspace override',
      before: { models, user, workspace },
      request: { selection: { modelId: 'a' } },
      after: { models, user: { modelId: 'a' } },
      expected: workspace,
    },
    {
      action: 'saving an override for a different workspace',
      before: { models, user },
      request: { workspaceId: 'two', selection: workspace },
      after: { models, user, workspace },
      expected: user,
    },
  ])(
    'keeps the confirmed selection after $action',
    ({ request, before, after, expected }) => {
      it.each([true, false])(
        'handles a failed refresh with interactive=%s during save',
        async (interactive) => {
          const fetch = vi
            .fn<typeof globalThis.fetch>()
            .mockResolvedValueOnce(Response.json(before))
            .mockResolvedValueOnce(Response.json(after))
            .mockResolvedValueOnce(Response.json({}, { status: 503 }));
          const { modelPreferences } = createJavaManagedAgentProvider({
            baseUrl: 'https://example.test',
            fetch,
          });
          const host = { ...provider, modelPreferences };
          await render('one', true, host);
          await flush();
          if (!interactive) await render('one', false, host);
          await act(async () => {
            await modelPreferences!.update(request, {});
          });
          if (!interactive) {
            expect(fetch).toHaveBeenCalledTimes(2);
            await render('one', true, host);
          }
          await flush();
          expect(alertText()).toContain('Could not load available models.');
          getSession.mockResolvedValueOnce({
            sessionId: 'session',
            agentId: binding.agentId,
            initialApprovalMode: 'default',
            modelSelection: expected,
            workspace: { workspaceId: 'one', cwdRelative: '.' },
          });
          await send();
          expect(create.mock.calls[0][0]).toMatchObject({
            ...expected,
            workspaceId: 'one',
          });
          expect(onCreated).toHaveBeenCalledWith('session', 'one');
        },
      );
    },
  );

  it('retains a saved workspace pair when a refresh fails', async () => {
    const { host, refresh } = subscribableHost();
    query.mockResolvedValueOnce({ models, user, workspace });
    await render('one', true, host);
    await flush();
    expect(editor.currentModel).toBe(keyB);
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await act(async () => refresh());
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...workspace,
      workspaceId: 'one',
    });
  });

  it('keeps a manual model across a failed workspace switch', async () => {
    query.mockResolvedValueOnce({ models, user });
    await render('one');
    await flush();
    await act(async () => editor.onSelectModel!(keyB));
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render('two');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      modelId: 'b',
      workspaceId: 'two',
    });
  });

  it('blocks an unconfirmed default after a failed workspace switch until reload succeeds', async () => {
    query.mockResolvedValueOnce({ models, user });
    await render('one');
    await flush();
    expect(editor.currentModel).toBe(keyA);
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render('two');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    await send();
    expect(create).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ models, user, workspace });
    await reloadModels();
    expect(alertText()).toBe('');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...workspace,
      workspaceId: 'two',
    });
  });

  it('requires reload after an initial transient failure and blocks unconfirmed submissions', async () => {
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render();
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    await send();
    expect(create).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ models, user });
    await reloadModels();
    expect(alertText()).toBe('');
    expect(editor.currentModel).toBe(keyA);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...user,
      workspaceId: 'one',
    });
  });

  it('keeps model and agent selections distinct when a catalog model matches the agent id', async () => {
    const collisionModels = [
      { modelId: 'qwen-code', label: 'Collision', reasoningEfforts: ['high'] },
    ];
    const collisionKey = managedModelKey({
      agentId: 'qwen-code',
      modelId: 'qwen-code',
    });
    query.mockResolvedValue({
      models: collisionModels,
      user: { modelId: 'qwen-code', reasoningEffort: 'high' },
    });
    await render();
    await flush();
    expect(editor.currentModel).toBe(collisionKey);
    expect(editor.availableModels).toEqual([
      {
        id: fallbackKey,
        hostModelId: 'qwen-code',
        label: 'Server default model',
      },
      { id: collisionKey, hostModelId: 'qwen-code', label: 'Collision' },
    ]);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      modelId: 'qwen-code',
      reasoningEffort: 'high',
      workspaceId: 'one',
    });
  });

  it('allows selecting the server default next to a same-named catalog model', async () => {
    const collisionModels = [
      { modelId: 'qwen-code', label: 'Collision', reasoningEfforts: ['high'] },
    ];
    const collisionKey = managedModelKey({
      agentId: 'qwen-code',
      modelId: 'qwen-code',
    });
    query.mockResolvedValue({ models: collisionModels });
    await render();
    await flush();
    expect(editor.currentModel).toBe(fallbackKey);
    await act(async () => editor.onSelectModel!(collisionKey));
    expect(editor.currentModel).toBe(collisionKey);
    await act(async () => editor.onSelectModel!(fallbackKey));
    expect(editor.currentModel).toBe(fallbackKey);
    await send();
    expect(create.mock.calls[0][0]).not.toHaveProperty('modelId');
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  it('treats a workspace 404 after a successful load as a failure', async () => {
    query.mockResolvedValueOnce({ models, user });
    await render('one');
    await flush();
    query.mockRejectedValueOnce(
      Object.assign(new Error('not found'), { status: 404 }),
    );
    await render('two');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    await send();
    expect(create).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ models, user, workspace });
    await reloadModels();
    expect(alertText()).toBe('');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...workspace,
      workspaceId: 'two',
    });
  });

  it('retains a confirmed workspace selection when returning to it during a failure', async () => {
    query.mockResolvedValueOnce({ models, user, workspace });
    await render('one');
    await flush();
    expect(editor.currentModel).toBe(keyB);
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render('two');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render('one');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...workspace,
      workspaceId: 'one',
    });
  });

  it('keeps model selection keys distinct for colon-containing ids', () => {
    expect(managedModelKey({ agentId: 'a', modelId: 'b:c' })).not.toBe(
      managedModelKey({ agentId: 'a:b', modelId: 'c' }),
    );
    expect(managedModelKey({ agentId: 'a' })).not.toBe(
      managedModelKey({ agentId: 'a', modelId: 'a' }),
    );
  });

  it('filters fallback-agent presets whose model is absent from the catalog', async () => {
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        modelPresets: [
          { agentId: 'qwen-code', modelId: 'a', label: 'Preset A' },
          { agentId: 'qwen-code', modelId: 'removed', label: 'Removed' },
        ],
      },
    };
    query.mockResolvedValue({ models, user });
    await render('one', true, host);
    await flush();
    expect(editor.availableModels).toEqual([
      { id: keyA, hostModelId: 'a', label: 'Preset A' },
      { id: keyB, hostModelId: 'b', label: 'B' },
    ]);
  });

  it('keeps a manual model when switching back to a workspace with a failed refresh', async () => {
    query.mockResolvedValueOnce({
      models: [{ modelId: 'a', label: 'A', reasoningEfforts: ['low'] }],
      user,
    });
    await render('one');
    await flush();
    expect(editor.currentModel).toBe(keyA);
    query.mockResolvedValueOnce({ models, user });
    await render('two');
    await flush();
    await act(async () => editor.onSelectModel!(keyB));
    expect(editor.currentModel).toBe(keyB);
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render('one');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      modelId: 'b',
      workspaceId: 'one',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  it('uses the latest confirmed personal default after returning to a workspace whose refresh fails', async () => {
    query.mockResolvedValueOnce({ models, user });
    await render('one');
    await flush();
    expect(editor.currentModel).toBe(keyA);
    query.mockResolvedValueOnce({
      models,
      user: { modelId: 'b', reasoningEffort: 'high' },
    });
    await render('two');
    await flush();
    expect(editor.currentModel).toBe(keyB);
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render('one');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      modelId: 'b',
      reasoningEffort: 'high',
      workspaceId: 'one',
    });
  });

  it('disables model selection while preferences are loading', async () => {
    const pending = Promise.withResolvers<ManagedModelPreferencesSnapshot>();
    query.mockReturnValueOnce(pending.promise);
    await render('one', true);
    await flush();
    expect(editor.modelControlsDisabled).toBe(true);
    await act(async () => {
      pending.resolve({ models, user, workspace });
      await Promise.resolve();
    });
    await flush();
    expect(editor.modelControlsDisabled).toBe(false);
  });

  it('leaves the sole remaining model unselected until explicitly chosen', async () => {
    const { host, refresh } = subscribableHost();
    query.mockResolvedValueOnce({ models, user });
    await render('one', true, {
      ...host,
      workspaceBinding: {
        ...host.workspaceBinding!,
        modelPresets: models.map(({ modelId, label }) => ({
          modelId,
          label,
          agentId: binding.agentId,
        })),
      },
    });
    await flush();
    await act(async () => editor.onSelectModel!(keyB));
    query.mockResolvedValueOnce({
      models: [{ modelId: 'a', label: 'A', reasoningEfforts: ['low'] }],
      user,
    });
    await act(async () => refresh());
    await flush();
    expect(alertText()).toContain('Channel unavailable — select another');
    expect(editor.availableModels?.map((item) => item.id)).toEqual([keyA]);
    expect(editor.currentModel).toBe('');
    expect(editor.modelPlaceholder).toBe('(not set)');
    await send();
    expect(create).not.toHaveBeenCalled();
    await act(async () => editor.onSelectModel!(keyA));
    expect(editor.currentModel).toBe(keyA);
    expect(alertText()).toBe('');
    getSession.mockResolvedValueOnce({
      sessionId: 'session',
      agentId: binding.agentId,
      initialApprovalMode: 'default',
      modelSelection: { modelId: 'a' },
      workspace: { workspaceId: 'one', cwdRelative: '.' },
    });
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      modelId: 'a',
      workspaceId: 'one',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
    expect(onCreated).toHaveBeenCalledWith('session', 'one');
  });

  it('allows reselecting the server default on the empty-session form after the catalog empties', async () => {
    const { host, refresh } = subscribableHost();
    query.mockResolvedValueOnce({ models, user });
    await render('one', true, { ...host, workspaceBinding: binding });
    await flush();
    async function chooseModel(label: string) {
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('#managed-model-select')!
          .click(),
      );
      const option = [
        ...document.querySelectorAll<HTMLElement>('[role="option"]'),
      ].find((item) => item.textContent === label);
      expect(option).toBeDefined();
      await act(async () => option!.click());
    }
    await chooseModel('B');
    query.mockResolvedValueOnce({ models: [] });
    await act(async () => refresh());
    await flush();
    const submit = container.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    expect(submit.disabled).toBe(true);
    expect(container.querySelector('#managed-model-select')?.textContent).toBe(
      'Select Model',
    );
    await chooseModel('Server default model');
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0]).not.toHaveProperty('modelId');
    expect(onCreated).toHaveBeenCalledWith('session', 'one');
  });

  it('blocks submission when a manual selection disappears from the last confirmed catalog until it is reselected', async () => {
    query.mockResolvedValueOnce({ models, user });
    await render('one');
    await flush();
    await act(async () => editor.onSelectModel!(keyB));
    query.mockResolvedValueOnce({
      models: [{ modelId: 'a', label: 'A', reasoningEfforts: ['low'] }],
      user,
    });
    await render('two');
    await flush();
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render('one');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    await send();
    expect(create).not.toHaveBeenCalled();
    await act(async () => editor.onSelectModel!(keyA));
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      modelId: 'a',
      workspaceId: 'one',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  it('restores a manual selection after reload when the refreshed catalog includes it', async () => {
    query.mockResolvedValueOnce({ models, user });
    await render('one');
    await flush();
    await act(async () => editor.onSelectModel!(keyB));
    query.mockResolvedValueOnce({
      models: [{ modelId: 'a', label: 'A', reasoningEfforts: ['low'] }],
      user,
    });
    await render('two');
    await flush();
    query.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { status: 503 }),
    );
    await render('one');
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    await send();
    expect(create).not.toHaveBeenCalled();
    query.mockResolvedValueOnce({ models, user });
    await reloadModels();
    expect(alertText()).toBe('');
    expect(editor.currentModel).toBe(keyB);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      modelId: 'b',
      workspaceId: 'one',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  it('passes the raw model id to host welcome and composer callbacks while keeping the internal selection key', async () => {
    const renderWelcomeHeader = vi.fn(() => null);
    const renderWelcomeFooter = vi.fn(() => null);
    const renderComposerFooter = vi.fn(() => null);
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        modelPresets: [
          { agentId: 'qwen-code', modelId: 'a', label: 'Preset A' },
        ],
      },
    };
    query.mockResolvedValueOnce({ models, user });
    await render('one', true, host, {
      renderWelcomeHeader,
      renderWelcomeFooter,
      renderComposerFooter,
    });
    await flush();
    expect(renderWelcomeHeader).toHaveBeenCalled();
    expect(editor.currentModel).toBe(keyA);
    expect(editor.availableModels).toEqual([
      { id: keyA, hostModelId: 'a', label: 'Preset A' },
      { id: keyB, hostModelId: 'b', label: 'B' },
    ]);
    expect(renderWelcomeHeader).toHaveBeenLastCalledWith(
      expect.objectContaining({ currentModel: 'a' }),
    );
    expect(renderWelcomeFooter).toHaveBeenLastCalledWith(
      expect.objectContaining({ currentModel: 'a' }),
    );
    expect(renderComposerFooter.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ currentModel: 'a' }),
    );
  });

  it('loads model preferences when approval-mode selection is unavailable', async () => {
    const getSessionOptions = vi.fn().mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      modelSelectionSupported: true,
      reasoningEffortSupported: true,
    });
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        list: vi.fn().mockResolvedValue({
          supported: true,
          data: workspaces,
          supportsApprovalModeSelection: false,
        }),
        getSessionOptions,
      },
    };
    query.mockResolvedValueOnce({ models, user, workspace });
    await render('one', true, host);
    await flush();
    expect(getSessionOptions).toHaveBeenCalledWith(
      'qwen-code',
      expect.anything(),
    );
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...workspace,
      workspaceId: 'one',
    });
  });

  it('shows and retries session-options failures when approval-mode selection is unavailable', async () => {
    const getSessionOptions = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        modelSelectionSupported: true,
        reasoningEffortSupported: true,
      });
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        list: vi.fn().mockResolvedValue({
          supported: true,
          data: workspaces,
          supportsApprovalModeSelection: false,
        }),
        getSessionOptions,
      },
    };
    query.mockResolvedValueOnce({ models, user, workspace });
    await render('one', true, host);
    await flush();
    expect(alertText()).toContain('Could not load available models.');
    expect(alertText()).toContain('offline');
    await reloadModels();
    expect(alertText()).toBe('');
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...workspace,
      workspaceId: 'one',
    });
  });

  it.each([404, 405, 501])(
    'keeps legacy creation usable when session options return %i',
    async (status) => {
      const getSessionOptions = vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('missing'), { status }));
      const host = {
        ...provider,
        workspaceBinding: {
          ...provider.workspaceBinding!,
          list: vi.fn().mockResolvedValue({
            supported: true,
            data: workspaces,
            supportsApprovalModeSelection: false,
          }),
          getSessionOptions,
        },
      };
      query.mockResolvedValue({ models, user, workspace });
      await render('one', true, host);
      await flush();
      expect(getSessionOptions).toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(alertText()).toBe('');
      await send();
      expect(create.mock.calls[0][0]).toMatchObject({
        workspaceId: 'one',
        agentId: 'qwen-code',
      });
      expect(create.mock.calls[0][0]).not.toHaveProperty('modelId');
      expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
    },
  );

  it('keeps a host-pinned preset submittable on a legacy server', async () => {
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        modelPresets: [
          { agentId: 'qwen-code', modelId: 'pinned', label: 'Pinned' },
        ],
        list: vi.fn().mockResolvedValue({
          supported: true,
          data: workspaces,
          supportsApprovalModeSelection: false,
        }),
        getSessionOptions: vi.fn().mockRejectedValue(
          Object.assign(new Error('missing'), {
            status: 404,
            code: 'not_found',
          }),
        ),
      },
    };
    await render('one', true, host);
    await flush();
    expect(alertText()).toBe('');
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      workspaceId: 'one',
      modelId: 'pinned',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('reasoningEffort');
  });

  it('keeps the agent default when a handoff agent has no matching preset', async () => {
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        modelPresets: [
          { agentId: 'other-agent', modelId: 'foreign', label: 'Foreign' },
        ],
      },
    };
    await render('one', true, host, {
      handoff: {
        sourceSessionId: 'source',
        agentId: 'qwen-code',
        text: 'resume',
        truncated: false,
      },
    });
    await flush();
    expect(editor.currentModel).toBe(fallbackKey);
    expect(
      editor.availableModels?.find((item) => item.id === fallbackKey),
    ).toMatchObject({ hostModelId: 'qwen-code' });
    await act(async () => editor.onSelectModel!(keyA));
    expect(
      editor.availableModels?.some((item) => item.id === fallbackKey),
    ).toBe(true);
    await act(async () => editor.onSelectModel!(fallbackKey));
    expect(editor.currentModel).toBe(fallbackKey);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      workspaceId: 'one',
      agentId: 'qwen-code',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('modelId');
  });

  it('deduplicates a handoff fallback key against a surviving agent-level preset', async () => {
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        modelPresets: [
          { agentId: 'qwen-code', modelId: 'hidden', label: 'Hidden' },
          { agentId: 'qwen-code', label: 'Default' },
        ],
      },
    };
    await render('one', true, host, {
      handoff: {
        sourceSessionId: 'source',
        agentId: 'qwen-code',
        text: 'resume',
        truncated: false,
      },
    });
    await flush();
    const keys = (editor.availableModels ?? []).map((item) => item.id);
    expect(keys.filter((key) => key === fallbackKey)).toHaveLength(1);
    expect(editor.currentModel).toBe(fallbackKey);
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      workspaceId: 'one',
      agentId: 'qwen-code',
    });
    expect(create.mock.calls[0][0]).not.toHaveProperty('modelId');
  });

  it('reports malformed session options instead of crashing when approval selection is unavailable', async () => {
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        list: vi.fn().mockResolvedValue({
          supported: true,
          data: workspaces,
          supportsApprovalModeSelection: false,
        }),
        getSessionOptions: vi.fn().mockResolvedValue({
          modelSelectionSupported: true,
          reasoningEffortSupported: true,
        }),
      },
    };
    query.mockResolvedValue({ models, user, workspace });
    await render('one', true, host);
    await flush();
    expect(alertText()).toContain(
      'The service returned unsupported approval modes.',
    );
    await send();
    expect(create.mock.calls[0][0]).not.toHaveProperty('modelId');
  });

  it('recovers a pending model selection after a session-options reload', async () => {
    const validOptions = {
      approvalMode: 'default',
      availableApprovalModes: ['default'],
      modelSelectionSupported: true,
      reasoningEffortSupported: true,
    };
    const getSessionOptions = vi
      .fn()
      .mockResolvedValueOnce(validOptions)
      .mockRejectedValueOnce(
        Object.assign(new Error('unavailable'), { status: 503 }),
      )
      .mockResolvedValueOnce(validOptions);
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        list: vi.fn().mockResolvedValue({
          supported: true,
          data: workspaces,
          supportsApprovalModeSelection: false,
        }),
        getSessionOptions,
      },
    };
    create.mockRejectedValueOnce(new Error('network'));
    await render('one', true, host);
    await flush();
    await send();
    expect(create).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    root = createRoot(container);
    await render('one', true, host);
    await flush();
    await flush();
    expect(alertText()).toContain('unavailable');
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry the same request',
    ) as HTMLButtonElement;
    expect(retry).toBeDefined();
    expect(retry.disabled).toBe(true);
    const reload = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Reload models',
    );
    expect(reload).toBeDefined();
    await act(async () => reload!.click());
    await flush();
    expect(alertText()).toBe('');
    expect(retry.disabled).toBe(false);
    await act(async () => retry.click());
    await flush();
    expect(create).toHaveBeenCalledTimes(2);
    expect(onCreated).toHaveBeenCalledWith('session', 'one');
  });

  it('retries a pending host-pinned preset on a legacy server', async () => {
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        modelPresets: [
          { agentId: 'qwen-code', modelId: 'pinned', label: 'Pinned' },
        ],
        list: vi.fn().mockResolvedValue({
          supported: true,
          data: workspaces,
          supportsApprovalModeSelection: false,
        }),
        getSessionOptions: vi.fn().mockRejectedValue(
          Object.assign(new Error('missing'), {
            status: 404,
            code: 'not_found',
          }),
        ),
      },
    };
    getSession.mockResolvedValue({
      sessionId: 'session',
      agentId: 'qwen-code',
      initialApprovalMode: 'default',
      modelSelection: { modelId: 'pinned' },
      workspace: { workspaceId: 'one', cwdRelative: '.' },
    });
    create.mockRejectedValueOnce(new Error('network'));
    await render('one', true, host);
    await flush();
    await send();
    expect(create).toHaveBeenCalledTimes(1);
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry the same request',
    );
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    await flush();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
    expect(onCreated).toHaveBeenCalledWith('session', 'one');
  });

  it('applies workspace defaults when approval options lack supported modes', async () => {
    const getSessionOptions = vi.fn().mockResolvedValue({
      approvalMode: 'default',
      availableApprovalModes: [],
      modelSelectionSupported: true,
      reasoningEffortSupported: true,
    });
    const host = {
      ...provider,
      workspaceBinding: {
        ...provider.workspaceBinding!,
        list: vi.fn().mockResolvedValue({
          supported: true,
          data: workspaces,
          supportsApprovalModeSelection: false,
        }),
        getSessionOptions,
      },
    };
    query.mockResolvedValueOnce({ models, user, workspace });
    await render('one', true, host);
    await flush();
    expect(alertText()).toBe('');
    await send();
    expect(create.mock.calls[0][0]).toMatchObject({
      ...workspace,
      workspaceId: 'one',
    });
  });
});
