/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowRunPreview } from './WorkflowRunPreview';
import { readFields, workflowArgs } from './workflow-inputs';

const { actions, connection, useActions } = vi.hoisted(() => ({
  actions: { readSavedWorkflow: vi.fn() },
  useActions: vi.fn(),
  connection: {
    sessionId: 's',
    supportedCommands: {
      workflowToolFeatures: { runSavedArgs: true, runSavedBudget: true },
    },
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => connection,
  useActions,
}));
const workflow = { name: 'echo', source: 'project' } as const;
const detail = {
  ...workflow,
  sessionId: 's',
  meta: { description: 'Echo', phases: [{ title: 'Inspect' }] },
  preview: {
    agentCallSites: 2,
    argsMaxDepth: 64,
    warningAgents: 15,
    warningTokens: 1500000,
  },
};
const run = vi.fn();
let root: Root;
const host = document.createElement('div');
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
async function open(result: unknown) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useActions.mockReturnValue(actions);
  actions.readSavedWorkflow.mockResolvedValueOnce(result);
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <WorkflowRunPreview
        workflow={workflow}
        startingName={null}
        onRun={run}
      />,
    ),
  );
  await act(async () => host.querySelector('button')!.click());
  expect(run).not.toHaveBeenCalled();
  return document.querySelector('[role=dialog]')!;
}
function confirm() {
  return Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === 'Confirm run',
  )!;
}
async function fill(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('saved workflow preview', () => {
  it('reads only the definition until confirmation and submits typed defaults', async () => {
    const dialog = await open({
      ...detail,
      inputs: [
        { name: 'topic', type: 'string', required: true },
        { name: 'limit', type: 'number', default: 0 },
        { name: 'dry', type: 'boolean', default: false },
      ],
    });
    expect(dialog.textContent).toContain('Inspect');
    expect(dialog.textContent).toContain('Static agent call sites: 2');
    expect(dialog.textContent).toContain('Warnings (not hard limits)');
    expect(confirm().disabled).toBe(true);
    await fill(dialog.querySelector('textarea')!, 'hello\nworld');
    expect(JSON.parse(dialog.querySelector('pre')!.textContent!)).toEqual({
      topic: 'hello\nworld',
      limit: 0,
      dry: false,
    });
    expect(run).not.toHaveBeenCalled();
    await act(async () => confirm().click());
    expect(run).toHaveBeenCalledExactlyOnceWith('s', {
      topic: 'hello\nworld',
      limit: 0,
      dry: false,
    });
  });
  it('blocks invalid JSON and keeps explicit null distinct from omission', async () => {
    const dialog = await open({ ...detail, preview: undefined });
    expect(dialog.textContent).not.toContain('Static agent');
    const input = dialog.querySelector('textarea')!;
    await fill(input, '{');
    expect(confirm().disabled).toBe(true);
    await fill(input, 'null');
    await act(async () => confirm().click());
    expect(run).toHaveBeenCalledExactlyOnceWith('s', null);
  });
  it('keeps budget out of args and blocks unsafe limits', async () => {
    const dialog = await open({
      ...detail,
      preview: { ...detail.preview, defaultModels: ['test:small'] },
    });
    const [input, concurrency, tokens] =
      dialog.querySelectorAll<HTMLInputElement>('fieldset input');
    for (const invalid of ['0', '1.5', '9007199254740992']) {
      await fill(input, invalid);
      expect(confirm().disabled).toBe(true);
    }
    await fill(input, '2');
    await fill(concurrency, '1');
    await fill(tokens, '42');
    await act(async () => {
      const select = dialog.querySelector('select')!;
      select.value = 'test:small';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => confirm().click());
    expect(run).toHaveBeenCalledExactlyOnceWith('s', undefined, {
      maxAgents: 2,
      concurrency: 1,
      maxOutputTokens: 42,
      defaultModel: 'test:small',
    });
  });
  it.each([
    [{ metaError: 'PRIVATE' }, 'metadata'],
    [{ preview: { ...detail.preview, error: 'syntax' } }, 'syntax'],
    [{ preview: { ...detail.preview, error: 'determinism' } }, 'Date'],
    [{ preview: { ...detail.preview, error: 'agent' } }, 'agent()'],
    [{ preview: { ...detail.preview, error: 'parallel' } }, 'parallel()'],
    [{ preview: { ...detail.preview, error: 'pipeline' } }, 'pipeline()'],
  ] as const)(
    'blocks known errors without quoting source %#',
    async (problem, label) => {
      const dialog = await open({ ...detail, script: 'PRIVATE', ...problem });
      expect(dialog.querySelector('[role=alert]')?.textContent).toContain(
        label,
      );
      expect(dialog.textContent).not.toContain('PRIVATE');
      expect(confirm()).toBeUndefined();
    },
  );
  it.each(['PRIVATE', 'metadata'])(
    'keeps scale hints and unknown codes non-blocking: %s',
    async (error) => {
      const dialog = await open({
        ...detail,
        preview: { ...detail.preview, error, fanOut: true },
      });
      expect(dialog.querySelector('[role=status]')?.textContent).toContain(
        'loops',
      );
      expect(dialog.textContent).not.toContain('PRIVATE');
      await act(async () => confirm().click());
      expect(run).toHaveBeenCalledTimes(1);
    },
  );
  it('preserves args and limits when confirming a fan-out warning', async () => {
    const dialog = await open({
      ...detail,
      preview: { ...detail.preview, fanOut: true },
    });
    expect(dialog.querySelector('[role=status]')?.textContent).toContain(
      'loops',
    );
    await fill(dialog.querySelector('textarea')!, 'false');
    await fill(dialog.querySelector('input')!, '2');
    expect(run).not.toHaveBeenCalled();
    await act(async () => confirm().click());
    expect(run).toHaveBeenCalledExactlyOnceWith('s', false, { maxAgents: 2 });
  });
  it('blocks a refusal-only preview without requiring statistics', async () => {
    const dialog = await open({
      ...detail,
      preview: { error: 'determinism' },
    });
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('Date');
    expect(dialog.textContent).not.toContain('Static agent');
    expect(confirm()).toBeUndefined();
  });
  it.each([
    'agentCallSites',
    'argsMaxDepth',
    'warningAgents',
    'warningTokens',
  ] as const)(
    'hides preview statistics when %s is missing',
    async (missing) => {
      const preview: Record<string, unknown> = {
        error: 'determinism',
        agentCallSites: 2,
        argsMaxDepth: 64,
        warningAgents: 15,
        warningTokens: 1500000,
      };
      delete preview[missing];
      const dialog = await open({ ...detail, preview });
      expect(dialog.querySelector('[role=alert]')?.textContent).toContain(
        'Date',
      );
      expect(dialog.textContent).not.toContain('Static agent');
      expect(dialog.textContent).not.toContain('Warnings');
    },
  );
  it('keeps drafts only while the input declaration stays the same', async () => {
    const topic = { name: 'topic', type: 'string', default: 'initial' };
    const dialog = await open({ ...detail, inputs: [topic] });
    const refresh = async (inputs: unknown[]) => {
      useActions.mockReturnValue({
        readSavedWorkflow: vi.fn().mockResolvedValue({ ...detail, inputs }),
      });
      await act(async () =>
        root.render(
          <WorkflowRunPreview
            workflow={workflow}
            startingName={null}
            onRun={run}
          />,
        ),
      );
    };
    const draft = () => dialog.querySelector('textarea')!;
    await fill(draft(), 'edited');
    await refresh([{ default: 'initial', name: 'topic', type: 'string' }]);
    expect(draft().value).toBe('edited');
    await refresh([topic, { name: 'count', type: 'number', required: true }]);
    expect(draft().value).toBe('initial');
    expect(confirm().disabled).toBe(true);
    await fill(dialog.querySelector('input')!, '3');
    await refresh([
      { ...topic, name: 'title' },
      { name: 'dry', type: 'boolean', default: false },
    ]);
    expect(run).not.toHaveBeenCalled();
    await act(async () => confirm().click());
    expect(run).toHaveBeenCalledExactlyOnceWith('s', {
      title: 'initial',
      dry: false,
    });
  });
  it('discards canceled drafts and restores focus to Run', async () => {
    const dialog = await open(detail);
    await fill(dialog.querySelector('textarea')!, '[1]');
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(document.querySelector('[role=dialog]')).toBeNull();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(host.querySelector('button')),
    );
    expect(run).not.toHaveBeenCalled();
  });
  it('preserves limits if budget support disappears and omits a cleared budget', async () => {
    const dialog = await open(detail);
    const field = () =>
      dialog.querySelector<HTMLInputElement>('fieldset input')!;
    await fill(field(), '3');
    connection.supportedCommands.workflowToolFeatures.runSavedBudget = false;
    try {
      await act(async () =>
        root.render(
          <WorkflowRunPreview
            workflow={workflow}
            startingName={null}
            onRun={run}
          />,
        ),
      );
      expect(field().value).toBe('3');
      expect(confirm().disabled).toBe(true);
      await fill(field(), '');
      expect(dialog.querySelector('fieldset')).toBeNull();
      await act(async () => confirm().click());
      expect(run).toHaveBeenCalledExactlyOnceWith('s', undefined);
    } finally {
      connection.supportedCommands.workflowToolFeatures.runSavedBudget = true;
    }
  });

  it('keeps an open draft and blocks confirming when argument support is lost', async () => {
    const dialog = await open(detail);
    await fill(dialog.querySelector('textarea')!, '"keep me"');
    expect(confirm().disabled).toBe(false);
    const render = () =>
      root.render(
        <WorkflowRunPreview
          workflow={workflow}
          startingName={null}
          onRun={run}
        />,
      );
    connection.supportedCommands.workflowToolFeatures.runSavedArgs = false;
    try {
      await act(async () => render());
      expect(document.querySelector('[role=dialog]')).not.toBeNull();
      expect(confirm().disabled).toBe(true);
      expect(document.body.textContent).toContain(
        'workflowRuns.startUnsupported',
      );
      await act(async () => {
        confirm().click();
      });
      expect(run).not.toHaveBeenCalled();
      connection.supportedCommands.workflowToolFeatures.runSavedArgs = true;
      await act(async () => render());
      expect(confirm().disabled).toBe(false);
      expect(dialog.querySelector('textarea')!.value).toBe('"keep me"');
      connection.supportedCommands.workflowToolFeatures.runSavedArgs = false;
      await act(async () => render());
      await act(async () => {
        host.querySelector('button')!.click();
      });
      expect(run).not.toHaveBeenCalled();
    } finally {
      connection.supportedCommands.workflowToolFeatures.runSavedArgs = true;
    }
  });
  it.each([
    null,
    { ...detail, sessionId: 'other' },
    { ...detail, source: 'user' },
    { ...detail, inputs: 'invalid' },
  ])(
    'does not launch with unavailable or mismatched inputs %#',
    async (result) => {
      await open(result);
      expect(confirm()).toBeUndefined();
    },
  );
});

describe('workflow inputs', () => {
  it('rejects malformed declarations and duplicate names', () => {
    const field = { name: 'n', type: 'number' };
    for (const inputs of [
      [field, field],
      [{ ...field, default: '1' }],
      [{ ...field, required: 1 }],
      [null],
      [{ ...field, type: 'function' }],
    ])
      expect(readFields(inputs)).toBeNull();
  });
  it('rejects invalid numbers and excessive nesting', () => {
    expect(workflowArgs([{ name: 'n', type: 'number' }], ['NaN'], 64)).toEqual({
      error: 'number',
      field: 'n',
    });
    expect(
      workflowArgs([{ name: 'id', type: 'number' }], ['9007199254740993'], 64),
    ).toEqual({ error: 'number', field: 'id' });
    for (const text of ['[1e999]', '[[1]]', 'no', '{"id":9007199254740993}'])
      expect(workflowArgs([], [text], 1)).toEqual({ error: 'json' });
  });
  it('preserves JSON types', () => {
    expect(workflowArgs([], ['  '], 64)).toStrictEqual({ args: undefined });
    for (const args of [0, false, '', [{ n: null }]])
      expect(workflowArgs([], [JSON.stringify(args)], 64)).toStrictEqual({
        args,
      });
  });
});
