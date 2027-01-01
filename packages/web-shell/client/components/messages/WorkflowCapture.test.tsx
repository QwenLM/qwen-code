/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WorkflowCapture } from './WorkflowCapture';

const { captureWorkflow, refreshCommands } = vi.hoisted(() => ({
  captureWorkflow: vi.fn(),
  refreshCommands: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => ({ captureWorkflow, refreshCommands }),
}));

const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function render() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WorkflowCapture sessionId="s" runId="wf_abc" busy={false} />
      </I18nProvider>,
    ),
  );
  const trigger = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'Save as workflow',
  )!;
  await act(async () => trigger.click());
  await act(async () => {
    await Promise.resolve();
  });
}

function pathNode() {
  return Array.from(document.querySelectorAll('[role=alertdialog] bdi')).find(
    (node) => node.textContent?.includes('.qwen/workflows/'),
  );
}

async function previewAndName() {
  captureWorkflow.mockResolvedValueOnce({
    changed: false,
    preview: { script: 'return 1', digest: 'd' },
  });
  await render();
  const dialog = document.querySelector('[role=alertdialog]')!;
  expect(dialog).not.toBeNull();
  expect(pathNode()?.closest('[role=status]')).toBeNull();
  const input = dialog.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      'value',
    )!.set!.call(input, 'my-report');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(pathNode()?.textContent).toContain('.qwen/workflows/my-report.js');
  expect(pathNode()?.closest('[role=status]')).toBeNull();

  const save = Array.from(dialog.querySelectorAll('button')).find(
    (button) => button.textContent?.trim().toLowerCase() === 'save',
  )!;
  return { dialog, save };
}

it('only announces the saved confirmation as a status', async () => {
  const { dialog, save } = await previewAndName();
  captureWorkflow.mockResolvedValueOnce({ changed: true });
  refreshCommands.mockResolvedValueOnce(undefined);
  await act(async () => save.click());
  expect(refreshCommands).toHaveBeenCalledOnce();
  await act(async () => {
    await Promise.resolve();
  });
  expect(dialog.querySelector('[role=status]')?.textContent).toContain(
    'Saved .qwen/workflows/my-report.js',
  );
});

it('reports an unavailable preview instead of staying in loading', async () => {
  captureWorkflow.mockResolvedValueOnce({ changed: false });
  await render();
  const dialog = document.querySelector('[role=alertdialog]')!;
  expect(dialog.querySelector('[role=alert]')?.textContent).toBe(
    'Workflow state changed before the action.',
  );
  expect(dialog.querySelector('[role=status]')).toBeNull();
});

it.each([
  [{ changed: false, exists: true }, 'Name already exists. Choose another.'],
  [{ changed: false }, 'Workflow state changed before the action.'],
  [null, 'Cannot confirm save. Check Saved before trying again.'],
] as const)(
  'retains the preview and name without refreshing on %j',
  async (result, message) => {
    const { dialog, save } = await previewAndName();
    if (result) captureWorkflow.mockResolvedValueOnce(result);
    else captureWorkflow.mockRejectedValueOnce(new Error('disconnected'));
    await act(async () => save.click());
    expect(dialog.querySelector('[role=alert]')?.textContent).toBe(message);
    expect(dialog.querySelector('input')?.value).toBe('my-report');
    expect(dialog.querySelector('pre')?.textContent).toBe('return 1');
    expect(refreshCommands).not.toHaveBeenCalled();
  },
);
