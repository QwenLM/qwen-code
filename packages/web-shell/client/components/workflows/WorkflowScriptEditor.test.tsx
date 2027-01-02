/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import {
  WORKFLOW_NAME_MAX_LENGTH,
  WORKFLOW_NAME_PATTERN,
} from '@qwen-code/qwen-code-core/agents/workflow-constants.js';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WorkflowScriptEditor } from './WorkflowScriptEditor';

const actions = vi.hoisted(() => ({
  readSavedWorkflow: vi.fn(),
  saveWorkflowCopy: vi.fn(),
}));
const connection = {
  status: 'connected',
  sessionId: 's',
  supportedCommands: {
    sessionId: 's',
    workflowToolFeatures: { saveCopy: true },
  } as { sessionId: string; workflowToolFeatures: { saveCopy: boolean } },
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => actions,
  useConnection: () => connection,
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
  connection.status = 'connected';
  connection.sessionId = 's';
  connection.supportedCommands.sessionId = 's';
  connection.supportedCommands.workflowToolFeatures.saveCopy = true;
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
    const diff = host.querySelector('[aria-label="diff.fileDiff"]');
    expect(diff?.textContent).toContain('return 1');
    expect(diff?.textContent).toContain('return 2');
    actions.readSavedWorkflow.mockResolvedValueOnce(current);
    await act(async () => submit().click());
    expect(actions.saveWorkflowCopy).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')).not.toBeNull();
    actions.saveWorkflowCopy.mockResolvedValueOnce({ changed: true });
    await act(async () => submit().click());
    expect(actions.saveWorkflowCopy).toHaveBeenCalledWith(
      'copy',
      'return 2',
      's',
    );
    expect(host.textContent).toContain('.qwen/workflows/copy.js');
    expect(document.activeElement).toBe(host.querySelector('[role=status]'));
  },
);

it.each([true, false])(
  'preserves a rejected draft (template: %s)',
  async (template) => {
    await render(template);
    await fill('textarea', 'return 44');
    actions.readSavedWorkflow.mockResolvedValue(original);
    actions.saveWorkflowCopy.mockResolvedValueOnce({ changed: false });
    await act(async () => submit().click());
    expect(actions.readSavedWorkflow).toHaveBeenCalledTimes(template ? 0 : 1);
    expect(actions.saveWorkflowCopy).toHaveBeenCalledWith(
      'copy',
      'return 44',
      's',
    );
    expect(host.querySelector('textarea')?.value).toBe('return 44');
    expect(host.querySelector('[role=alert]')).not.toBeNull();
  },
);

it('prevents saving while disconnected, even with cached capabilities', async () => {
  connection.status = 'disconnected';
  await render();
  expect(submit().disabled).toBe(true);
  expect(host.querySelector('[role=status]')).not.toBeNull();
  expect(actions.readSavedWorkflow).not.toHaveBeenCalled();
});

it('distinguishes a blocked dispatch from a possibly completed write', async () => {
  await render(true);
  actions.saveWorkflowCopy.mockResolvedValueOnce({
    changed: false,
    notSent: true,
  });
  await act(async () => submit().click());
  expect(host.textContent).toContain('Saving copies is unavailable');
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.querySelector('input')?.value).toBe('copy');
});

it('skips large diffs without truncating the draft', async () => {
  await render();
  const script = 'return 1;\n'.repeat(1001);
  await fill('textarea', script);
  expect(host.querySelector('textarea')?.value).toBe(script);
  expect(host.textContent).toContain('Diff omitted');
  expect(host.querySelector('[aria-label="diff.fileDiff"]')).toBeNull();
  expect(submit().disabled).toBe(false);
});

it('skips diffs above the character budget without truncating the draft', async () => {
  await render();
  const script = 'x'.repeat(100_001);
  await fill('textarea', script);
  expect(host.querySelector('textarea')?.value).toBe(script);
  expect(host.textContent).toContain('Diff omitted');
  expect(host.querySelector('[aria-label="diff.fileDiff"]')).toBeNull();
});

it('keeps the saved confirmation alone if the connection drops', async () => {
  await render();
  actions.readSavedWorkflow.mockResolvedValue(original);
  actions.saveWorkflowCopy.mockResolvedValueOnce({ changed: true });
  await act(async () => submit().click());
  connection.status = 'disconnected';
  await act(async () =>
    root.render(
      <WorkflowScriptEditor
        sessionId="s"
        initialScript={original.script}
        original={original}
      />,
    ),
  );
  expect(host.querySelectorAll('[role=status]')).toHaveLength(1);
  expect(host.querySelector('[role=status][tabindex="-1"]')).not.toBeNull();
});

it('derives name validation from the shared workflow name pattern', async () => {
  const names = [
    'a',
    'a'.repeat(WORKFLOW_NAME_MAX_LENGTH),
    'a'.repeat(WORKFLOW_NAME_MAX_LENGTH + 1),
    '../bad',
    'Upper',
    'a_b',
    '1abc',
    'a b',
    'a--b',
  ];
  await render();
  for (const name of names) {
    await fill('input', name);
    expect(submit().disabled).toBe(!WORKFLOW_NAME_PATTERN.test(name));
  }
});

it('shows the name-taken hint when save-copy reports a collision', async () => {
  await render();
  actions.readSavedWorkflow.mockResolvedValue(original);
  actions.saveWorkflowCopy.mockResolvedValueOnce({
    changed: false,
    exists: true,
  });
  await act(async () => submit().click());
  expect(host.textContent).toContain('Name taken. Choose another.');
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(submit().disabled).toBe(true);
});

it('associates the name hint and pins code direction', async () => {
  await render();
  const input = host.querySelector('input')!;
  const hint = document.getElementById(input.getAttribute('aria-describedby')!);
  expect(hint?.textContent).toContain('Start with a lowercase letter');
  expect(input.getAttribute('aria-invalid')).toBe('false');
  await fill('input', original.name);
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(hint?.textContent).toContain('Name taken. Choose another.');
  expect(host.querySelector('textarea')!.getAttribute('dir')).toBe('ltr');
  expect(input.getAttribute('dir')).toBe('ltr');
});

it('localizes the editor in Traditional Chinese', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <I18nProvider language="zh-TW">
        <WorkflowScriptEditor
          sessionId="s"
          initialScript={original.script}
          original={original}
        />
      </I18nProvider>,
    ),
  );
  expect(host.textContent).toContain('編輯副本');
});

it('keeps the draft baseline across a remount and flags a stale original', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <WorkflowScriptEditor
        sessionId="s"
        initialScript="return 1"
        original={{ ...original, script: 'return 1' }}
        draft={{
          basePath: original.scriptPath,
          script: 'return 2',
          name: 'copy',
          baseScript: 'return 0',
        }}
      />,
    ),
  );
  const diff = host.querySelector('[aria-label="diff.fileDiff"]');
  expect(diff?.textContent).toContain('return 0');
  expect(diff?.textContent).not.toContain('return 1');
  actions.readSavedWorkflow.mockResolvedValueOnce({
    ...original,
    script: 'return 1',
  });
  const save = Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent === 'Save a copy',
  )!;
  await act(async () => save.click());
  expect(actions.saveWorkflowCopy).not.toHaveBeenCalled();
  expect(host.querySelector('[role=alert]')).not.toBeNull();
});

it('hides the edit entry when the session cannot save copies', async () => {
  connection.supportedCommands.workflowToolFeatures.saveCopy = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <WorkflowScriptEditor
        sessionId="s"
        initialScript={original.script}
        original={original}
      />,
    ),
  );
  expect(host.querySelector('button')).toBeNull();
  expect(host.textContent).toBe('');
});

it.each(['connection', 'commands'] as const)(
  'hides the edit entry when the %s identity differs',
  async (identity) => {
    if (identity === 'connection') connection.sessionId = 'other';
    else connection.supportedCommands.sessionId = 'other';
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        <WorkflowScriptEditor
          sessionId="s"
          initialScript={original.script}
          original={original}
        />,
      ),
    );
    expect(host.querySelector('button')).toBeNull();
    expect(host.textContent).toBe('');
  },
);

it.each(['connection', 'commands'] as const)(
  'disables saving an open draft when the %s identity differs',
  async (identity) => {
    if (identity === 'connection') connection.sessionId = 'other';
    else connection.supportedCommands.sessionId = 'other';
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    document.body.append(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        <WorkflowScriptEditor
          sessionId="s"
          initialScript={original.script}
          original={original}
          draft={{
            basePath: original.scriptPath,
            script: 'return 2',
            name: 'copy',
            baseScript: original.script,
          }}
        />,
      ),
    );
    const save = Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent === 'Save a copy',
    )!;
    expect(save.disabled).toBe(true);
    expect(host.textContent).toContain('Saving copies is unavailable');
  },
);
