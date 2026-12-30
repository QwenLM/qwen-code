/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { StrictMode, type ComponentProps } from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getComposerDraftStorageKey } from '../../hooks/composer-draft-storage';
import type { ChatEditor } from '../ChatEditor';
import { SideTaskDraft } from './SideTaskDraft';
import {
  useSideTaskFirstSubmit,
  type SideTaskDraftState,
} from './side-task-first-submit';

const parent = { sessionId: 'parent', commands: [], models: [{ id: 'model' }] };
let editor: ComponentProps<typeof ChatEditor>;
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => parent,
}));
vi.mock('../../customization', () => ({
  useWebShellCustomization: () => ({}),
  resolveWebShellBackendCapabilities: () => ({ approval: true, plan: true }),
}));
vi.mock('../../hooks/useApprovalModes', () => ({
  useApprovalModes: () => ['default', 'auto'],
}));
vi.mock('../../i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../i18n')>()),
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('../composer/daemon-composer-integrations', () => ({
  DAEMON_COMPOSER_INTEGRATIONS: {},
}));
vi.mock('../ChatEditor', () => ({
  ChatEditor: (props: ComponentProps<typeof ChatEditor>) => {
    editor = props;
    return null;
  },
}));

afterEach(cleanup);
const images = [{ media_type: 'image/png', data: 'abc' }];
const files = [{ media_type: 'text/plain', name: 'a.txt', text: 'notes' }];
function mount(draft: SideTaskDraftState, createSession = vi.fn()) {
  const props = {
    draft,
    createSession,
    tabId: 'local',
    parentSessionId: 'parent',
    title: 'Side task',
    onCreated: vi.fn(),
    onTitleChange: vi.fn(),
    modelManagement: { allowAdd: false },
    onImageIngestionNotice: vi.fn(),
  };
  return { ...render(<SideTaskDraft {...props} />), props };
}

it('does not allocate on mount, empty submit, refused setup or close', () => {
  const { props, unmount } = mount({});
  expect(editor.draftScopeKey).toBe('local');
  expect(editor.composerScopeKey).toBeUndefined();
  expect(editor.onSubmit('  ')).toBe(false);
  expect(editor.onSubmit('/auth')).toBe(false);
  expect(props.onImageIngestionNotice).toHaveBeenCalledOnce();
  unmount();
  expect(props.createSession).not.toHaveBeenCalled();
});

it('discard clears only the closed tab’s stored draft after unmount', () => {
  const draft: SideTaskDraftState = {};
  const { unmount } = mount(draft);
  const key = getComposerDraftStorageKey(undefined, 'local')!;
  const other = getComposerDraftStorageKey(undefined, 'sibling')!;
  localStorage.setItem(key, 'unsent');
  localStorage.setItem(other, 'keep');
  unmount();
  draft.discard?.();
  expect(localStorage.getItem(key)).toBeNull();
  expect(localStorage.getItem(other)).toBe('keep');
  localStorage.removeItem(other);
});

it('retains attachments on create failure and claims a single retry even after switching parents', async () => {
  const draft: SideTaskDraftState = {};
  const deferred = Promise.withResolvers<{ sessionId: string }>();
  const create = vi
    .fn()
    .mockRejectedValueOnce(new Error('busy'))
    .mockReturnValueOnce(deferred.promise);
  const { props, unmount, getByRole } = mount(draft, create);
  const commit = vi.fn();
  act(() => {
    editor.onSelectModel?.('model');
  });
  act(() => editor.onSelectMode?.('auto'));
  const submit = () => editor.onSubmit('', images, files, commit);
  await act(async () => {
    expect(submit()).toBe(false);
    submit();
  });
  expect(getByRole('alert').textContent).toBe('sideTask.createFailed');
  expect(commit).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledOnce();
  act(() => {
    submit();
    submit();
  });
  expect(editor.modelControlsDisabled).toBe(true);
  expect(editor.workflowModePending).toBe(true);
  expect(editor.modeControlsDisabled).toBe(true);
  act(() => {
    editor.onSelectModel?.('late');
    editor.onSelectReasoningEffort?.('high');
    editor.onWorkflowModeChange?.(true);
    editor.onTogglePlan?.();
  });
  expect(draft.choices).toEqual({
    model: 'model',
    mode: 'auto',
    effort: undefined,
  });
  unmount();
  deferred.resolve({ sessionId: 'child' });
  await draft.creating;
  expect(create).toHaveBeenCalledTimes(2);
  expect(props.onCreated).toHaveBeenCalledWith('local', 'child');
  expect(commit).toHaveBeenCalledOnce();
  expect(draft.pending).toMatchObject({
    images,
    files,
    sessionId: 'child',
    choices: { model: 'model', mode: 'auto' },
  });
});

function handoff() {
  const draft: SideTaskDraftState = {
    pending: {
      sessionId: 'child',
      text: 'question',
      images,
      files,
      choices: { model: 'model', mode: 'auto' },
      metadata: { inputAnnotations: [] },
    },
  };
  const editor = {
    getText: () => 'question',
    editShellCommand: vi.fn(),
    clearText: vi.fn(),
    setText: vi.fn(),
    restoreImages: vi.fn(),
    restoreFiles: vi.fn(),
    restoreInputAnnotations: vi.fn(),
  };
  const actions = {
    setModel: vi.fn().mockResolvedValue(undefined),
    setReasoningEffort: vi.fn(),
    setWorkflowMode: vi.fn(),
  };
  const options = {
    draft,
    sessionId: 'child',
    blocked: false,
    actions,
    editorRef: { current: editor },
    submit: vi.fn(),
    allowedModes: ['auto'],
    setMode: vi.fn().mockResolvedValue(true),
    executionMode: 'default',
    planMode: false,
    reportError: vi.fn(),
  };
  const run = () =>
    renderHook(
      () =>
        useSideTaskFirstSubmit({ ...options } as unknown as Parameters<
          typeof useSideTaskFirstSubmit
        >[0]),
      { wrapper: StrictMode },
    );
  return { options, run, editor };
}

it('applies child settings once and never replays the handoff on remount', async () => {
  const { options, run } = handoff();
  options.sessionId = 'other';
  const view = run();
  expect(options.actions.setModel).not.toHaveBeenCalled();
  options.sessionId = 'child';
  await act(async () => {
    view.rerender();
  });
  expect(options.actions.setModel).toHaveBeenCalledWith('model');
  expect(options.setMode).toHaveBeenCalledWith('auto', false);
  expect(options.submit).toHaveBeenCalledWith(
    'question',
    images,
    files,
    expect.any(Function),
    { inputAnnotations: [] },
  );
  view.unmount();
  run();
  expect(options.submit).toHaveBeenCalledOnce();
});

it('applies effort, workflow and plan in order before submitting once', async () => {
  const { options, run } = handoff();
  const { setModel, setReasoningEffort, setWorkflowMode } = options.actions;
  Object.assign(options.draft.pending!.choices, {
    effort: 'high',
    workflow: false,
    plan: true,
  });
  await act(async () => {
    run();
  });
  expect(setReasoningEffort).toHaveBeenCalledExactlyOnceWith('high', {
    persistModelPreference: false,
  });
  expect(setWorkflowMode).toHaveBeenCalledExactlyOnceWith(false);
  expect(options.setMode).toHaveBeenCalledExactlyOnceWith('auto', true);
  expect(setModel).toHaveBeenCalledBefore(setReasoningEffort);
  expect(setReasoningEffort).toHaveBeenCalledBefore(setWorkflowMode);
  expect(setWorkflowMode).toHaveBeenCalledBefore(options.setMode);
  expect(options.setMode).toHaveBeenCalledBefore(options.submit);
  expect(options.submit).toHaveBeenCalledOnce();
});

it('restores an explicitly edited multiline command as shell input without dispatch', () => {
  const { options, run, editor } = handoff();
  options.draft.pending = {
    sessionId: 'child',
    text: '!echo one\necho two',
    metadata: { shellMode: true },
    choices: {},
    images: undefined,
    files: undefined,
    editOnly: true,
  };
  run();
  expect(editor.editShellCommand).toHaveBeenCalledExactlyOnceWith(
    'echo one\necho two',
  );
  expect(editor.setText).not.toHaveBeenCalled();
  expect(options.submit).not.toHaveBeenCalled();
});

it('uses the child execution mode for a plan-only selection', async () => {
  const { options, run } = handoff();
  options.draft.pending!.choices = { plan: true };
  options.executionMode = 'auto';
  await act(async () => {
    run();
  });
  expect(options.setMode).toHaveBeenCalledExactlyOnceWith('auto', true);
  expect(options.submit).toHaveBeenCalledOnce();
});

it('rechecks blocked after an async choice without clearing or replaying the child editor', async () => {
  const { options, run, editor } = handoff();
  const setting = Promise.withResolvers<void>();
  options.actions.setModel.mockReturnValue(setting.promise);
  options.blocked = true;
  const view = run();
  expect(options.draft.pending).toBeDefined();
  expect(options.actions.setModel).not.toHaveBeenCalled();
  options.blocked = false;
  view.rerender();
  expect(options.draft.preparing).toBe(true);
  options.blocked = true;
  view.rerender();
  await act(async () => {
    setting.resolve();
  });
  options.blocked = false;
  view.rerender();
  expect(options.draft.preparing).toBe(false);
  expect(options.actions.setModel).toHaveBeenCalledOnce();
  expect(options.setMode).not.toHaveBeenCalled();
  expect(options.submit).not.toHaveBeenCalled();
  expect(editor.clearText).not.toHaveBeenCalled();
});

it('leaves the payload in the original child editor when switching during model setup', async () => {
  const { options, run, editor } = handoff();
  const setting = Promise.withResolvers<void>();
  options.actions.setModel.mockReturnValue(setting.promise);
  const view = run();
  expect(editor.setText).toHaveBeenCalledWith('question', { focus: false });
  expect(editor.restoreImages).toHaveBeenCalledWith(images);
  expect(editor.restoreFiles).toHaveBeenCalledWith(files);
  view.unmount();
  await act(async () => {
    setting.resolve();
  });
  run();
  expect(options.submit).not.toHaveBeenCalled();
  expect(editor.clearText).not.toHaveBeenCalled();
  expect(options.actions.setModel).toHaveBeenCalledOnce();
});

it('restores the child editor instead of silently sending with a disallowed mode', async () => {
  const { options, run, editor } = handoff();
  options.allowedModes = [];
  await act(async () => {
    run();
  });
  expect(options.submit).not.toHaveBeenCalled();
  expect(options.setMode).not.toHaveBeenCalled();
  expect(editor.setText).toHaveBeenCalledWith('question', { focus: false });
  expect(editor.restoreFiles).toHaveBeenCalledWith(files);
  expect(editor.restoreImages).toHaveBeenCalledWith(images);
});
