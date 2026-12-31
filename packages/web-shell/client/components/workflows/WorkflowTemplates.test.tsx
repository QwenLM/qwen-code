/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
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
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WorkflowTemplates />
      </I18nProvider>,
    ),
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

it.each([
  { changed: true, editAgain: false },
  { changed: false, editAgain: false },
  { changed: true, editAgain: true },
])(
  'only clears the submitted draft after dismissal %j',
  async ({ changed, editAgain }) => {
    await render('s', true);
    await click('Templates');
    await click('Edit a copy');
    await fill('input', 'first');
    await fill('textarea', 'return 11');
    const save = Promise.withResolvers<{ changed: boolean }>();
    actions.saveWorkflowCopy.mockReturnValueOnce(save.promise);
    await click('Save a copy');
    await dismiss();
    if (editAgain) {
      await click('Templates');
      await fill('textarea', 'return 22');
      await dismiss();
    }
    await act(async () => save.resolve({ changed }));
    await click('Templates');
    if (changed && !editAgain) {
      expect(draft()).toBeNull();
      expect(source()).toBe(workflowTemplates.understand);
    } else {
      expect(draft()?.value).toBe(editAgain ? 'return 22' : 'return 11');
    }
  },
);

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
