/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from './i18n';
import { SideTaskPanel } from './components/artifacts/SideTaskPanel';
import {
  useSideTaskFirstSubmit,
  type SideTaskDraftState,
} from './components/artifacts/side-task-first-submit';

const connection = {
  sessionId: 'child',
  status: 'connected',
  loadingTranscript: true,
  workflowModeStatus: 'syncing',
};
const setMode = vi.fn().mockResolvedValue(true);
const setWorkflowMode = vi.fn(async () => {
  if (connection.workflowModeStatus !== 'ready')
    throw Error('workflow not ready');
});
const setText = vi.fn();
const submit = vi.fn();
const reportError = vi.fn();
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
  useConnection: () => connection,
  useActions: () => ({ setWorkflowMode }),
  useWorkspace: () => ({ client: {}, workspaceCwd: '/tmp/project' }),
  useTranscriptBlocks: () => blocks,
  useTranscriptHistory: () => ({ loading: false, hasMore: false }),
}));
vi.mock('./session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => ({}),
}));
vi.mock('./components/ChatPane', () => ({
  ChatPane: ({ sideTaskDraft }: { sideTaskDraft?: SideTaskDraftState }) => {
    useSideTaskFirstSubmit({
      draft: sideTaskDraft,
      sessionId: connection.sessionId,
      blocked: false,
      actions: { setWorkflowMode },
      submit,
      reportError,
      editorRef: {
        current: {
          getText: () => 'question',
          setText,
          clearText: vi.fn(),
          isShellMode: () => false,
        },
      },
      executionMode: 'default',
      planMode: false,
      allowedModes: ['default', 'auto'],
      setMode,
    } as unknown as Parameters<typeof useSideTaskFirstSubmit>[0]);
    return null;
  },
}));
const blocks: Array<{ kind: string; text: string }> = [];
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  blocks.length = 0;
});
function mount() {
  const pending = {
    sessionId: 'child',
    text: 'question',
    choices: { workflow: true, mode: 'auto', plan: false },
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  const draft: SideTaskDraftState = { pending };
  const view = () => (
    <I18nProvider language="en">
      <SideTaskPanel
        tabId="local"
        sessionId="child"
        parentSessionId="parent"
        workspaceCwd="/tmp/project"
        title="Side task"
        draft={draft}
        sessionWorkflowEnabled
        createSession={vi.fn()}
        onCreated={vi.fn()}
        onTitleChange={vi.fn()}
      />
    </I18nProvider>
  );
  return { ...render(view()), view, draft, pending };
}

it.each(['unknown', 'existing user message'])(
  'allows manual recovery without sending for %s',
  async (reason) => {
    if (reason === 'existing user message')
      blocks.push({ kind: 'user', text: 'already sent' });
    Object.assign(connection, {
      loadingTranscript: false,
      workflowModeStatus: reason === 'unknown' ? 'unknown' : 'ready',
      workflowMode: { available: true },
      currentMode: 'default',
    });
    const { getByRole, draft, pending } = mount();
    expect(draft.pending).toBe(pending);
    expect(setText).not.toHaveBeenCalled();
    await act(async () =>
      getByRole('button', { name: 'Edit message' }).click(),
    );
    expect(setText).toHaveBeenCalledWith('question', { focus: false });
    expect(draft.pending).toBeUndefined();
    expect(setWorkflowMode).not.toHaveBeenCalled();
    expect(setMode).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  },
);

it('waits for child workflow config after transcript settlement', async () => {
  Object.assign(connection, {
    loadingTranscript: true,
    workflowModeStatus: 'syncing',
    workflowMode: undefined,
    currentMode: undefined,
  });
  const { rerender, view, draft, pending } = mount();
  expect(setWorkflowMode).not.toHaveBeenCalled();
  connection.loadingTranscript = false;
  await act(async () => {
    rerender(view());
  });
  expect.soft(setWorkflowMode).not.toHaveBeenCalled();
  expect.soft(draft.pending).toBe(pending);
  expect.soft(reportError).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  for (const update of [
    { currentMode: 'default' },
    { workflowModeStatus: 'ready' },
    {
      workflowMode: { requested: false, available: true, effective: false },
      workflowModePending: true,
    },
    { workflowModePending: false, currentMode: undefined },
    { currentMode: 'plan' },
  ]) {
    Object.assign(connection, update);
    rerender(view());
    expect(draft.pending).toBe(pending);
    expect(setWorkflowMode).not.toHaveBeenCalled();
    expect(setMode).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  }
  Object.assign(connection, { planExecutionMode: 'default' });
  await act(async () => {
    rerender(view());
  });
  expect(setWorkflowMode).toHaveBeenCalledExactlyOnceWith(true);
  expect(setMode).toHaveBeenCalledExactlyOnceWith('auto', false);
  expect(submit).toHaveBeenCalledOnce();
  expect(draft.pending).toBeUndefined();
  expect(reportError).not.toHaveBeenCalled();
});
