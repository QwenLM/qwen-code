/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { clearWorkflowDrafts } from './WorkflowScriptEditor';
import { WorkflowTemplates } from './WorkflowTemplates';
import { workflowTemplates } from './workflow-templates';

vi.mock('../../utils/clipboard', () => ({ writeClipboardText: vi.fn() }));
const actions = vi.hoisted(() => ({
  saveWorkflowCopy: vi.fn(),
  runSavedWorkflow: vi.fn(),
}));
let connection: {
  status: 'connected';
  sessionId: string;
  supportedCommands?: {
    sessionId: string;
    workflowToolFeatures: { saveCopy: boolean };
    savedWorkflows: { name: string }[];
  };
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actions,
  useConnection: () => connection,
}));

const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
const button = (name: string) =>
  Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent === name,
  );
const click = (name: string) => act(async () => button(name)!.click());
const source = () => document.querySelector('[role=dialog] code')?.textContent;
const status = () => document.querySelector('[role=status]')?.textContent;
const draft = () => document.querySelector('textarea');
async function fill(selector: 'input' | 'textarea', value: string) {
  const field = document.querySelector(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(field),
      'value',
    )!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function render(
  sessionId: string,
  saveCopy?: boolean,
  commandsId = sessionId,
  strict = false,
) {
  connection = {
    status: 'connected',
    sessionId,
    supportedCommands:
      saveCopy === undefined
        ? undefined
        : {
            sessionId: commandsId,
            workflowToolFeatures: { saveCopy },
            savedWorkflows: [{ name: 'taken' }],
          },
  };
  const tree = (
    <I18nProvider language="en">
      <WorkflowTemplates />
    </I18nProvider>
  );
  await act(async () =>
    root.render(strict ? <StrictMode>{tree}</StrictMode> : tree),
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearWorkflowDrafts();
  vi.unstubAllGlobals();
  expect(actions.runSavedWorkflow).not.toHaveBeenCalled();
  vi.clearAllMocks();
});

it('previews locally and reports the outcome of explicit copies only', async () => {
  await render('s');
  await click('Templates');
  expect(button('Edit a copy')).toBeUndefined();
  expect(source()).toBe(workflowTemplates.understand);
  await click('Review and verify');
  expect(source()).toBe(workflowTemplates.review);
  expect(writeClipboardText).not.toHaveBeenCalled();
  await click('Copy');
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(
    workflowTemplates.review,
  );
  expect(status()).toBe('Copied!');
  vi.mocked(writeClipboardText).mockRejectedValueOnce(new Error('denied'));
  await click('Copy');
  expect(status()).toBe('Failed to copy to the clipboard');
  await click('Understand code');
  expect(status()).toBe('');
  expect(source()).toBe(workflowTemplates.understand);
  expect(actions.saveWorkflowCopy).not.toHaveBeenCalled();
});

it('clears copy feedback after the shared flash window', async () => {
  vi.useFakeTimers();
  try {
    await render('s');
    await click('Templates');
    await click('Copy');
    expect(status()).toBe('Copied!');
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(status()).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it('disables copy and suppresses feedback while the clipboard write is pending', async () => {
  await render('s');
  await click('Templates');
  await click('Copy');
  expect(status()).toBe('Copied!');
  const pending = Promise.withResolvers<void>();
  vi.mocked(writeClipboardText).mockReturnValueOnce(pending.promise);
  const copy = button('Copy')!;
  await act(async () => copy.click());
  expect(button('Copy')!.disabled).toBe(true);
  expect(status()).toBe('');
  await act(async () => {
    pending.resolve();
    await pending.promise;
  });
  expect(button('Copy')!.disabled).toBe(false);
  expect(status()).toBe('Copied!');
});

it('focuses the requested draft and saves only an explicit new project copy', async () => {
  await render('s', true);
  await click('Templates');
  await click('Review and verify');
  expect(draft()).toBeNull();
  button('Edit a copy')!.focus();
  await click('Edit a copy');
  expect(draft()?.value).toBe(workflowTemplates.review);
  expect(document.activeElement).toBe(draft());
  expect(button('Copy')).toBeUndefined();
  await fill('textarea', 'return 42');
  await fill('input', 'taken');
  expect(button('Save a copy')!.disabled).toBe(true);
  await fill('input', 'fresh');
  expect(actions.saveWorkflowCopy).not.toHaveBeenCalled();
  actions.saveWorkflowCopy.mockResolvedValueOnce({ changed: true });
  await click('Save a copy');
  expect(actions.saveWorkflowCopy).toHaveBeenCalledExactlyOnceWith(
    'fresh',
    'return 42',
    's',
  );
  expect(status()).toContain('.qwen/workflows/fresh.js');
  await click('Discard draft');
  expect(source()).toBe(workflowTemplates.review);
  expect(writeClipboardText).not.toHaveBeenCalled();
});

async function dismiss() {
  await act(async () => {
    draft()!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(button('Templates')),
  );
}

it('blocks dismissal and template switches while a save is in flight', async () => {
  await render('s', true);
  await click('Templates');
  await click('Edit a copy');
  await fill('input', 'fresh');
  await fill('textarea', 'return 11');
  const save = Promise.withResolvers<{ changed: boolean }>();
  actions.saveWorkflowCopy.mockReturnValueOnce(save.promise);
  await act(async () => button('Save a copy')!.click());
  expect(button('Saving…')!.disabled).toBe(true);
  expect(button('Discard draft')!.disabled).toBe(true);
  expect(button('Review and verify')!.disabled).toBe(true);

  expect(document.querySelector('[data-slot=dialog-close]')).toBeNull();
  await act(async () => {
    draft()!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(draft()?.value).toBe('return 11');
  await act(async () => button('Review and verify')!.click());
  expect(draft()?.value).toBe('return 11');

  await act(async () => save.resolve({ changed: false }));
  expect(document.querySelector('[role=alert]')?.textContent).toContain(
    'Save not confirmed',
  );
  expect(button('Discard draft')!.disabled).toBe(false);
  expect(button('Review and verify')!.disabled).toBe(false);
  expect(document.querySelector('[data-slot=dialog-close]')).not.toBeNull();
});

it('retires the draft after a successful save', async () => {
  await render('s', true);
  await click('Templates');
  await click('Edit a copy');
  await fill('input', 'fresh');
  await fill('textarea', 'return 11');
  actions.saveWorkflowCopy.mockResolvedValueOnce({ changed: true });
  await click('Save a copy');
  expect(status()).toContain('.qwen/workflows/fresh.js');
  await click('Review and verify');
  await click('Understand code');
  expect(draft()).toBeNull();
  expect(source()).toBe(workflowTemplates.understand);
});

it('releases the busy lock when a save rejects', async () => {
  await render('s', true);
  await click('Templates');
  await click('Edit a copy');
  await fill('input', 'fresh');
  await fill('textarea', 'return 11');
  actions.saveWorkflowCopy.mockRejectedValueOnce(new Error('offline'));
  await click('Save a copy');
  expect(document.querySelector('[role=alert]')?.textContent).toContain(
    'Save not confirmed',
  );
  expect(button('Discard draft')!.disabled).toBe(false);
  expect(button('Review and verify')!.disabled).toBe(false);
});

it('keeps copy feedback under StrictMode', async () => {
  await render('s', true, 's', true);
  await click('Templates');
  await click('Copy');
  expect(status()).toBe('Copied!');
  await click('Edit a copy');
  await fill('input', 'fresh');
  await fill('textarea', 'return 11');
  actions.saveWorkflowCopy.mockResolvedValueOnce({ changed: true });
  await click('Save a copy');
  expect(status()).toContain('.qwen/workflows/fresh.js');
});

it('clears template drafts when the session or capability changes', async () => {
  await render('s', true);
  await click('Templates');
  await click('Edit a copy');
  await fill('input', 'old');
  await fill('textarea', 'return 11');
  await render('next', true);
  expect(draft()).toBeNull();
  await render('s', true);
  expect(draft()).toBeNull();
  expect(source()).toBe(workflowTemplates.understand);
  await click('Edit a copy');
  await fill('input', 'temp');
  await fill('textarea', 'return 22');
  await render('s', false);
  expect(draft()).toBeNull();
  await render('s', true);
  expect(draft()).toBeNull();
  expect(source()).toBe(workflowTemplates.understand);
});

it('restores a template draft after the dialog host remounts', async () => {
  await render('s', true);
  await click('Templates');
  await click('Edit a copy');
  await fill('input', 'kept');
  await fill('textarea', 'return 55');
  act(() => root.unmount());
  host.remove();
  document.body.append(host);
  root = createRoot(host);
  await render('s', true);
  await click('Templates');
  expect(draft()?.value).toBe('return 55');
  expect(document.querySelector('input')?.value).toBe('kept');
});

it('returns focus on Escape and preserves drafts until explicit discard', async () => {
  await render('s', true);
  await click('Templates');
  await click('Edit a copy');
  await fill('input', 'unsaved');
  await fill('textarea', 'return 77');
  await dismiss();
  await click('Templates');
  expect(draft()?.value).toBe('return 77');
  await click('Review and verify');
  expect(draft()).toBeNull();
  await click('Understand code');
  expect(document.querySelector('input')?.value).toBe('unsaved');
  expect(draft()?.value).toBe('return 77');
  await click('Discard draft');
  expect(draft()).toBeNull();
  expect(source()).toBe(workflowTemplates.understand);
  expect(actions.saveWorkflowCopy).not.toHaveBeenCalled();
});

it('resets on template, session and capability changes, ignoring late saves', async () => {
  await render('s', true);
  await click('Templates');
  await click('Edit a copy');
  await fill('input', 'old');
  await click('Review and verify');
  expect(draft()).toBeNull();
  await click('Edit a copy');
  expect(draft()?.value).toBe(workflowTemplates.review);
  expect(document.querySelector('input')?.value).toBe('');
  await fill('input', 'pending');
  const save = Promise.withResolvers<{ changed: boolean }>();
  actions.saveWorkflowCopy.mockReturnValueOnce(save.promise);
  await click('Save a copy');
  await render('next', true);
  expect(draft()).toBeNull();
  await click('Edit a copy');
  await act(async () => save.resolve({ changed: true }));
  expect(document.querySelector('input')?.value).toBe('');
  expect(status()).toBeUndefined();
  await render('next', false);
  expect(draft()).toBeNull();
  expect(button('Edit a copy')).toBeUndefined();
  await click('Copy');
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(
    workflowTemplates.understand,
  );
  await render('next', true, 's');
  expect(button('Edit a copy')).toBeUndefined();
  await render('next', true);
  expect(draft()).toBeNull();
  expect(actions.saveWorkflowCopy).toHaveBeenCalledExactlyOnceWith(
    'pending',
    workflowTemplates.review,
    's',
  );
});
