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

const parent = {
  sessionId: 'parent',
  capabilities: { features: ['session_shell_command'] },
  commands: [] as Array<{
    name: string;
    description: string;
    source: string;
  }>,
  skills: [] as string[],
  models: [{ id: 'model' }],
};
let editor: ComponentProps<typeof ChatEditor>;
const editorHandle = vi.hoisted(() => ({
  clearText: vi.fn(),
  clearAttachments: vi.fn(),
  editShellCommand: vi.fn(),
  focus: vi.fn(),
  restoreFiles: vi.fn(),
  restoreImages: vi.fn(),
  restoreInputAnnotations: vi.fn(),
  setText: vi.fn(),
}));
const customizationState = vi.hoisted(() => ({
  value: {} as Record<string, unknown>,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => parent,
}));
vi.mock('../../customization', () => ({
  useWebShellCustomization: () => customizationState.value,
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
vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  const ChatEditorMock = forwardRef<
    typeof editorHandle,
    ComponentProps<typeof ChatEditor>
  >(function MockChatEditor(props, ref) {
    editor = props;
    useImperativeHandle(ref, () => editorHandle);
    return null;
  });
  return { ChatEditor: ChatEditorMock };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  parent.sessionId = 'parent';
  parent.commands = [];
  parent.skills = [];
  customizationState.value = {};
});
const images = [{ media_type: 'image/png', data: 'abc' }];
const files = [{ media_type: 'text/plain', name: 'a.txt', text: 'notes' }];
function mount(
  draft: SideTaskDraftState,
  createSession = vi.fn(),
  overrides: Record<string, unknown> = {},
) {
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
    ...overrides,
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

it('discard clears only the closed tab’s stored draft and unmount clears focus', () => {
  const draft: SideTaskDraftState = {};
  const { unmount } = mount(draft);
  const key = getComposerDraftStorageKey(undefined, 'local')!;
  const other = getComposerDraftStorageKey(undefined, 'sibling')!;
  localStorage.setItem(key, 'unsent');
  localStorage.setItem(other, 'keep');
  draft.discard?.();
  expect(editorHandle.clearText).toHaveBeenCalledOnce();
  expect(editorHandle.clearAttachments).toHaveBeenCalledOnce();
  expect(localStorage.getItem(key)).toBeNull();
  expect(localStorage.getItem(other)).toBe('keep');
  unmount();
  expect(draft.focus).toBeUndefined();
  localStorage.removeItem(other);
});

it('retains attachments on create failure and claims a single retry even after switching parents', async () => {
  const draft: SideTaskDraftState = {};
  const deferred = Promise.withResolvers<{ sessionId: string }>();
  const error = new Error('busy');
  const onError = vi.fn();
  const create = vi
    .fn()
    .mockRejectedValueOnce(error)
    .mockReturnValueOnce(deferred.promise);
  const { props, unmount, getByRole, queryByRole } = mount(draft, create, {
    onError,
  });
  const commit = vi.fn();
  const metadata = { inputAnnotations: [] };
  act(() => {
    editor.onSelectModel?.('model');
  });
  act(() => editor.onSelectMode?.('auto'));
  const submit = () => editor.onSubmit('', images, files, commit, metadata);
  act(() => {
    expect(submit()).toBe(false);
    submit();
  });
  expect(editor.disabled).toBe(true);
  expect(editor.submitDisabled).toBe(true);
  expect(getByRole('status').textContent).toBe('sideTask.creating');
  expect(create).toHaveBeenCalledOnce();
  await act(async () => {
    await draft.creating;
  });
  expect(editor.disabled).toBe(false);
  expect(editor.submitDisabled).toBe(false);
  expect(queryByRole('status')).toBeNull();
  expect(getByRole('alert').textContent).toBe('sideTask.createFailed');
  expect(onError).toHaveBeenCalledWith(error, 'sideTask.createFailed');
  expect(commit).not.toHaveBeenCalled();
  act(() => {
    submit();
    submit();
  });
  expect(queryByRole('alert')).toBeNull();
  expect(getByRole('status')).toBeTruthy();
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
    metadata,
    choices: { model: 'model', mode: 'auto' },
  });
});

it('restores a recovered handoff payload with attachments into the draft', () => {
  const recovered = {
    sessionId: 'gone',
    text: 'recover attachments',
    choices: { model: 'model', mode: 'auto' },
    images,
    files,
    metadata: { inputAnnotations: [] },
  };
  const draft: SideTaskDraftState = {
    choices: recovered.choices,
    recovered,
  };
  mount(draft);
  expect(editorHandle.setText).toHaveBeenCalledWith('recover attachments', {
    focus: false,
  });
  expect(editorHandle.restoreImages).toHaveBeenCalledWith(images);
  expect(editorHandle.restoreFiles).toHaveBeenCalledWith(files);
  expect(editorHandle.restoreInputAnnotations).toHaveBeenCalledWith([]);
  expect(draft.recovered).toBeUndefined();
  expect(editor.currentModel).toBe('model');
  expect(editor.currentMode).toBe('auto');
});

it('filters setup commands only when model management disallows additions', () => {
  parent.commands = [
    {
      name: 'auth',
      description: 'Authenticate',
      source: 'builtin-command',
    },
    { name: 'help', description: 'Help', source: 'builtin-command' },
  ];
  const restricted = mount({});
  expect(editor.commands.map((c) => c.name)).toEqual(['help']);
  restricted.unmount();
  const allowed = mount({}, vi.fn(), { modelManagement: { allowAdd: true } });
  expect(editor.commands.map((c) => c.name)).toEqual(['auth', 'help']);
  expect(allowed.props.modelManagement.allowAdd).toBe(true);
});

it('hides host-hidden commands and skills in the draft', () => {
  parent.commands = [
    { name: 'auth', description: 'Auth', source: 'builtin-command' },
    { name: 'help', description: 'Help', source: 'builtin-command' },
    { name: 'secret', description: 'Secret', source: 'user-command' },
    { name: 'other', description: 'Other', source: 'user-command' },
  ];
  parent.skills = ['secret', 'other', 'help'];
  customizationState.value = {
    hiddenCommands: new Set(['auth', 'secret', 'solo']),
    hiddenSlashCommandScope: 'all',
  };
  const scoped = mount({}, vi.fn(), { modelManagement: { allowAdd: true } });
  expect(scoped.props.createSession).not.toHaveBeenCalled();
  expect(editor.commands.map((c) => c.name)).toEqual(['help', 'other']);
  expect(editor.skills?.map((skill) => skill.name)).toEqual(['other', 'help']);
  scoped.unmount();
  customizationState.value = {
    hiddenCommands: new Set(['auth', 'secret', 'solo']),
    hiddenSlashCommandScope: 'builtins',
  };
  mount({}, vi.fn(), { modelManagement: { allowAdd: true } });
  expect(editor.commands.map((c) => c.name)).toEqual([
    'help',
    'secret',
    'other',
  ]);
  expect(editor.skills?.map((skill) => skill.name)).toEqual([
    'secret',
    'other',
    'help',
  ]);
});

it('copies shell metadata into the child handoff', async () => {
  const draft: SideTaskDraftState = {};
  const create = vi.fn().mockResolvedValue({ sessionId: 'child' });
  const { props } = mount(draft, create);
  act(() => {
    expect(
      editor.onSubmit('!pwd', undefined, undefined, vi.fn(), {
        shellMode: true,
      }),
    ).toBe(false);
  });
  await act(async () => {
    await draft.creating;
  });
  expect(props.onCreated).toHaveBeenCalledWith('local', 'child');
  expect(draft.pending?.metadata).toMatchObject({ shellMode: true });
});

it('keeps attachments in the draft when shell submission is rejected', () => {
  const { props } = mount({});
  expect(
    editor.onSubmit('!ls', images, files, vi.fn(), { shellMode: true }),
  ).toBe(false);
  expect(editor.onSubmit('!echo hello', images, files, vi.fn())).toBe(false);
  expect(props.createSession).not.toHaveBeenCalled();
  expect(props.onImageIngestionNotice).toHaveBeenCalledTimes(2);
  expect(props.onImageIngestionNotice).toHaveBeenCalledWith(
    'warning',
    'composerShell.attachmentsUnsupported',
  );
});

it('rejects submission when the draft belongs to a different parent session', () => {
  parent.sessionId = 'other';
  const draft: SideTaskDraftState = {};
  const { props } = mount(draft);
  const commit = vi.fn();
  expect(editor.onSubmit('stale', undefined, undefined, commit)).toBe(false);
  expect(props.createSession).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
});

it('restores pre-populated draft choices when mounted again', () => {
  const draft: SideTaskDraftState = {
    choices: { model: 'model', mode: 'auto', plan: true },
  };
  mount(draft);
  expect(editor.currentModel).toBe('model');
  expect(editor.currentMode).toBe('auto');
  expect(editor.planMode).toBe(true);
  expect(draft.choices).toEqual({
    model: 'model',
    mode: 'auto',
    plan: true,
  });
});

it('shows creating state and reports failure when remounted with a pending create', async () => {
  const deferred = Promise.withResolvers<{ error: unknown }>();
  const onError = vi.fn();
  const draft: SideTaskDraftState = { creating: deferred.promise };
  const error = new Error('rejected after remount');
  const { getByRole, queryByRole } = mount(draft, vi.fn(), { onError });
  expect(editor.disabled).toBe(true);
  expect(getByRole('status').textContent).toBe('sideTask.creating');
  await act(async () => {
    deferred.resolve({ error });
    await deferred.promise;
  });
  expect(draft.creating).toBeUndefined();
  expect(editor.disabled).toBe(false);
  expect(queryByRole('status')).toBeNull();
  expect(getByRole('alert').textContent).toBe('sideTask.createFailed');
  expect(onError).toHaveBeenCalledWith(error, 'sideTask.createFailed');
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
    isShellMode: () => false,
    editShellCommand: vi.fn(),
    clearText: vi.fn(),
    clearAttachments: vi.fn(),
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
  expect(
    options.editorRef.current.restoreInputAnnotations,
  ).toHaveBeenCalledWith([]);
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
    { focus: false },
  );
  expect(editor.setText).not.toHaveBeenCalled();
  expect(options.submit).not.toHaveBeenCalled();
});

it('restores shell mode after failed setup and clears it once on accepted shell send', async () => {
  const failed = handoff();
  failed.options.draft.pending = {
    sessionId: 'child',
    text: '!echo one\necho two',
    metadata: { shellMode: true },
    choices: { model: 'model' },
    images: undefined,
    files: undefined,
  };
  failed.options.actions.setModel.mockRejectedValueOnce(new Error('nope'));
  await act(async () => {
    failed.run();
  });
  expect(failed.editor.editShellCommand).toHaveBeenCalledWith(
    'echo one\necho two',
    { focus: false },
  );
  expect(failed.options.submit).not.toHaveBeenCalled();
  expect(failed.editor.clearText).not.toHaveBeenCalled();
  expect(failed.options.reportError).toHaveBeenCalledWith(
    expect.any(Error),
    'sideTask.promptFailed',
  );

  const accepted = handoff();
  accepted.options.draft.pending = {
    sessionId: 'child',
    text: '!echo one\necho two',
    metadata: { shellMode: true },
    choices: { model: 'model' },
    images: undefined,
    files: undefined,
  };
  accepted.editor.getText = () => 'echo one\necho two';
  accepted.options.submit.mockReturnValue(true);
  await act(async () => {
    accepted.run();
  });
  expect(accepted.options.submit).toHaveBeenCalledWith(
    '!echo one\necho two',
    undefined,
    undefined,
    expect.any(Function),
    { shellMode: true },
  );
  expect(accepted.editor.clearText).toHaveBeenCalledExactlyOnceWith({
    exitShellMode: true,
  });
  expect(accepted.editor.clearAttachments).toHaveBeenCalledOnce();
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
  expect(options.reportError).toHaveBeenCalledWith(
    expect.any(Error),
    'sideTask.promptFailed',
  );
});

it('does not clear the child editor when submission declines or mode switch fails', async () => {
  const declined = handoff();
  declined.options.submit.mockReturnValue(false);
  await act(async () => {
    declined.run();
  });
  expect(declined.options.draft.pending).toBeUndefined();
  expect(declined.editor.clearText).not.toHaveBeenCalled();
  expect(declined.editor.clearAttachments).not.toHaveBeenCalled();

  const refused = handoff();
  refused.options.setMode.mockResolvedValue(false);
  await act(async () => {
    refused.run();
  });
  expect(refused.options.submit).not.toHaveBeenCalled();
  expect(refused.editor.clearText).not.toHaveBeenCalled();
  expect(refused.editor.setText).toHaveBeenCalledWith('question', {
    focus: false,
  });
  expect(refused.options.reportError).toHaveBeenCalledWith(
    expect.any(Error),
    'sideTask.promptFailed',
  );
});

it('clears child text and attachments once after an accepted submission', async () => {
  const { options, run, editor } = handoff();
  options.submit.mockImplementation(
    (
      _text: string,
      _images: unknown,
      _files: unknown,
      commit: (() => void) | undefined,
    ) => {
      commit?.();
      return false;
    },
  );
  await act(async () => {
    run();
  });
  expect(options.submit).toHaveBeenCalledOnce();
  expect(editor.clearText).toHaveBeenCalledOnce();
  expect(editor.clearAttachments).toHaveBeenCalledOnce();
});

it('does not submit into a different mounted session during preparation or commit', async () => {
  const pending = Promise.withResolvers<void>();
  const { options, run, editor } = handoff();
  options.actions.setModel.mockReturnValue(pending.promise);
  const view = run();
  options.sessionId = 'other';
  view.rerender();
  await act(async () => {
    pending.resolve();
  });
  expect(options.submit).not.toHaveBeenCalled();
  expect(editor.clearText).not.toHaveBeenCalled();

  const committing = handoff();
  let capturedCommit: (() => void) | undefined;
  committing.options.submit.mockImplementation(
    (
      _text: string,
      _images: unknown,
      _files: unknown,
      commit: (() => void) | undefined,
    ) => {
      capturedCommit = commit;
      return false;
    },
  );
  const commitView = committing.run();
  await act(async () => {});
  expect(capturedCommit).toBeDefined();
  committing.options.sessionId = 'other';
  await act(async () => {
    commitView.rerender();
  });
  act(() => capturedCommit?.());
  expect(committing.editor.clearText).not.toHaveBeenCalled();
  expect(committing.editor.clearAttachments).not.toHaveBeenCalled();
});
