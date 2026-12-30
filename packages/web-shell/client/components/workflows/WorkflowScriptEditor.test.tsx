/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkflowScriptEditor } from './WorkflowScriptEditor';

const actions = vi.hoisted(() => ({
  readSavedWorkflow: vi.fn(),
  saveWorkflowCopy: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actions,
  useConnection: () => ({
    sessionId: 's',
    supportedCommands: {
      sessionId: 's',
      workflowToolFeatures: { saveCopy: true },
    },
  }),
}));
const original = {
  v: 1,
  sessionId: 's',
  name: 'ext:a',
  source: 'extension',
  scriptPath: '/ext/a.js',
  script: 'return 1',
  meta: null,
} as const;
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
const submit = () =>
  host.querySelectorAll('button')[host.querySelectorAll('button').length - 1]!;
async function fill(selector: string, value: string) {
  const field = host.querySelector(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(field),
      'value',
    )!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function render(template = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <WorkflowScriptEditor
        sessionId="s"
        initialScript={original.script}
        original={template ? undefined : original}
      />,
    ),
  );
  if (!template) await act(async () => submit().click());
  await fill('input', '../bad');
  expect(submit().disabled).toBe(true);
  await fill('input', 'copy');
}

it.each([
  null,
  { ...original, script: 'return 3' },
  { ...original, scriptPath: '/different' },
])(
  'requires confirmation for a changed or unavailable source %#',
  async (current) => {
    await render();
    await fill('textarea', 'return 2');
    expect(host.querySelector('pre')?.textContent).toBe(
      '- return 1\n+ return 2',
    );
    actions.readSavedWorkflow.mockResolvedValueOnce(current);
    await act(async () => submit().click());
    expect(actions.saveWorkflowCopy).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')).not.toBeNull();
    actions.saveWorkflowCopy.mockResolvedValueOnce(true);
    await act(async () => submit().click());
    expect(actions.saveWorkflowCopy).toHaveBeenCalledWith(
      'copy',
      'return 2',
      's',
    );
    expect(host.textContent).toContain('.qwen/workflows/copy.js');
  },
);

it.each([true, false])(
  'preserves a rejected draft (template: %s)',
  async (template) => {
    await render(template);
    actions.readSavedWorkflow.mockResolvedValue(original);
    actions.saveWorkflowCopy.mockResolvedValueOnce(false);
    await act(async () => submit().click());
    expect(actions.readSavedWorkflow).toHaveBeenCalledTimes(template ? 0 : 1);
    expect(actions.saveWorkflowCopy).toHaveBeenCalledWith(
      'copy',
      original.script,
      's',
    );
    expect(host.querySelector('textarea')?.value).toBe(original.script);
    expect(host.querySelector('[role=alert]')).not.toBeNull();
  },
);
