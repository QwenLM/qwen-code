// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import {
  CommitChanges,
  isValidPreviewSnapshot,
  type Request,
  type Result,
  type Locator,
} from './CommitChanges';
import { I18nProvider, type WebShellLanguage } from '@/i18n';

const data = {
  v: 1 as const,
  target: 'bound',
  previewId: 'snapshot',
  head: 'a'.repeat(40),
  files: [{ path: 'mixed', version: 'v', staged: true, unstaged: true }],
  stagedPatch: '+existing\n+staged',
  identity: { name: 'Test', email: 'test@example.org' },
};
const preview: Result = { operation: 'preview', data };
const session = { sessionId: 's' };
const call =
  vi.fn<(request: Request, signal: AbortSignal) => Promise<Result>>();
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  call.mockReset().mockResolvedValue(preview);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render(
  locator: Locator = session,
  gitOperations = ['preview', 'stage', 'unstage', 'commit'],
  language: WebShellLanguage = 'en',
) {
  await act(async () =>
    root.render(
      <I18nProvider language={language}>
        <CommitChanges
          gitOperations={gitOperations}
          call={call}
          locator={locator}
        />
      </I18nProvider>,
    ),
  );
}
const button = (text: string) =>
  Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === text,
  )!;
const click = async (element: HTMLElement) => act(async () => element.click());

it('preserves in-flight write and original requestId retry when preview grant narrows', async () => {
  await render(undefined, ['preview', 'stage']);
  let rejectWrite!: (error: Error) => void;
  let writeSignal: AbortSignal | undefined;
  call.mockImplementationOnce(async (_request, signal) => {
    writeSignal = signal;
    return new Promise((_resolve, reject) => {
      rejectWrite = reject;
    });
  });
  const stageButton = Array.from(container.querySelectorAll('button')).find(
    (b) =>
      b.getAttribute('aria-label') === 'Stage a' || b.textContent === 'Stage',
  )!;
  await click(stageButton);
  const firstCall = call.mock.calls[call.mock.calls.length - 1]!;
  expect(firstCall[0].operation).toBe('stage');
  await render(session, ['stage']);
  expect(container.querySelector('section')).toBeNull();
  expect(writeSignal?.aborted).toBe(false);
  await act(async () => rejectWrite(new TypeError('network lost')));
  await render(session, ['preview', 'stage']);
  await vi.waitFor(() => expect(button('Retry request')).toBeDefined());
  const retryButton = button('Retry request');
  call.mockResolvedValueOnce({
    operation: 'stage',
    data: { v: 1, head: data.head },
  });
  await click(retryButton);
  await vi.waitFor(() => {
    const retryCall = call.mock.calls[call.mock.calls.length - 2]![0];
    expect(retryCall).toEqual(firstCall[0]);
  });
});

it.each(['Stage', 'Unstage'])(
  'sends %s with versions then refreshes and keeps keyboard focus',
  async (label) => {
    const workspace = { workspaceId: 'w', cwdRelative: '.' };
    await render(workspace);
    const operation = label === 'Stage' ? 'stage' : 'unstage';
    call.mockResolvedValueOnce({ operation, data: { v: 1, head: data.head } });
    await click(button(label));
    expect(call.mock.calls.map(([request]) => request)).toEqual([
      { ...workspace, operation: 'preview' },
      {
        ...workspace,
        operation,
        target: 'bound',
        previewId: 'snapshot',
        expectedHead: data.head,
        requestId: expect.any(String),
        files: [{ path: 'mixed', version: 'v' }],
      },
      { ...workspace, operation: 'preview' },
    ]);
    expect(document.activeElement).toBe(button('Refresh'));
  },
);
it.each([
  ['.A', 'a@b', 'name'],
  ['Alice,', 'a@b', 'name'],
  ['Alice;', 'a@b', 'name'],
  ['"Alice', 'a@b', 'name'],
  ['A<', 'a@b', 'name'],
  ['A\u202e', 'a@b', 'name'],
  ['A', 'a..b@c', 'email'],
  ['A', 'a@b@c', 'email'],
  ['A'.repeat(129), 'a@b', 'name'],
  ['A', 'a'.repeat(253) + '@b', 'email'],
])('blocks invalid identity %#', async (name, email, field) => {
  call.mockResolvedValueOnce({
    operation: 'preview',
    data: { ...data, identity: { name, email } },
  });
  await render();
  const message = container.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(message, 'message');
    message.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(container.querySelector<HTMLInputElement>('[type=checkbox]')!);
  expect(button('Commit staged changes').disabled).toBe(true);
  const inputs = container.querySelectorAll<HTMLInputElement>(
    'label input:not([type=checkbox])',
  );
  expect(inputs[0]?.getAttribute('aria-invalid')).toBe(
    String(field === 'name'),
  );
  expect(inputs[1]?.getAttribute('aria-invalid')).toBe(
    String(field === 'email'),
  );
  expect(message.getAttribute('aria-invalid')).toBe('false');
  expect(button('Commit staged changes').disabled).toBe(true);
  for (const input of [inputs[0], inputs[1]]) {
    const describedBy = input?.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(
      document.getElementById(describedBy!)?.textContent?.length,
    ).toBeGreaterThan(20);
  }
});

it('requires confirmation again after editing and submits only the explicit identity and message', async () => {
  await render();
  expect(container.querySelector('pre')?.textContent).toBe(data.stagedPatch);
  const submit = button('Commit staged changes');
  const confirm = container.querySelector<HTMLInputElement>('[type=checkbox]')!;
  await click(confirm);
  expect(submit.disabled).toBe(true);
  const name = container.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(name, 'Manual');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(confirm.checked).toBe(false);
  await click(confirm);
  const message = container.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(message, 'message');
    message.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(confirm.checked).toBe(false);
  await click(confirm);
  expect(submit.disabled).toBe(false);
  call.mockResolvedValueOnce({
    operation: 'commit',
    data: { v: 1, head: 'b'.repeat(40) },
  });
  await click(submit);
  expect(call.mock.calls[1]?.[0]).toEqual({
    ...session,
    operation: 'commit',
    identity: { ...data.identity, name: 'Manual' },
    message: 'message',
    expectedHead: data.head,
    target: data.target,
    previewId: data.previewId,
    requestId: expect.any(String),
  });
  expect(call.mock.calls[2]?.[0]).toEqual({ ...session, operation: 'preview' });
  expect(container.querySelector('textarea')?.value).toBe('');
  expect(container.querySelector('input')?.value).toBe(data.identity.name);
});
it.each(['Refresh', 'Stage', 'Unstage'])(
  'preserves manual identity on %s only for the same target',
  async (action) => {
    await render();
    const fields = () =>
      Array.from(
        container.querySelectorAll<HTMLInputElement>(
          'input:not([type=checkbox])',
        ),
      );
    const draft = ['Manual', 'manual@example.test'];
    act(() =>
      fields().forEach((field, i) => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(field, draft[i]);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }),
    );
    expect(fields().map((field) => field.value)).toEqual(draft);
    if (action !== 'Refresh')
      call.mockResolvedValueOnce({
        operation: action === 'Stage' ? 'stage' : 'unstage',
        data: { v: 1, head: data.head },
      });
    await click(button(action));
    expect(fields().map((field) => field.value)).toEqual(draft);
    call.mockResolvedValueOnce({
      operation: 'preview',
      data: { ...data, target: 'rebound' },
    });
    await click(button('Refresh'));
    expect(fields().map((field) => field.value)).toEqual([
      'Test',
      'test@example.org',
    ]);
  },
);
it('discards late previews on target change and disables incomplete commits', async () => {
  let finish!: (value: Result) => void;
  call
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({
      operation: 'preview',
      data: { ...data, stagedPatch: '' },
    });
  await render();
  await render({ sessionId: 'other' });
  expect(call.mock.calls[0]?.[1].aborted).toBe(true);
  await act(async () => finish(preview));
  expect(container.textContent).toContain('Commit unavailable');
  expect(button('Commit staged changes')).toBeUndefined();
});
it('discards a late unknown write after a session switch', async () => {
  await render();
  const late = Promise.withResolvers<Result>();
  call.mockReturnValueOnce(late.promise);
  await click(button('Stage'));
  await render({ sessionId: 'other' });
  expect(call.mock.calls[1][1].aborted).toBe(true);
  await act(async () => late.reject(new Error()));
  expect(button('Retry request')).toBeUndefined();
  expect(call.mock.calls[2][0]).toEqual({
    sessionId: 'other',
    operation: 'preview',
  });
});

it('only retries the original confirmed request, not a failed refresh', async () => {
  await render();
  call
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({
      operation: 'stage',
      data: { v: 1, head: data.head },
    })
    .mockRejectedValueOnce(new Error());
  await click(button('Stage'));
  await click(button('Retry request'));
  expect(call.mock.calls[2][0]).toEqual(call.mock.calls[1][0]);
  expect(button('Retry request')).toBeUndefined();
});

it('does not replay an uncertain write or show raw diagnostics', async () => {
  await render();
  call.mockRejectedValueOnce(new Error('raw'));
  await click(button('Stage'));
  expect(container.querySelector('[role=alert]')?.textContent).not.toContain(
    'raw',
  );
  expect(button('Stage')).toBeUndefined();
  await click(button('Refresh'));
  expect(call.mock.calls.map(([request]) => request.operation)).toEqual([
    'preview',
    'stage',
    'preview',
  ]);
});

it('does not offer deterministic 409 retries and recovers through Refresh', async () => {
  await render();
  call.mockRejectedValueOnce(
    Object.assign(new Error('stale'), { status: 409 }),
  );
  await click(button('Stage'));
  expect(button('Retry request')).toBeUndefined();
  expect(container.querySelector('[role=alert]')).not.toBeNull();
  await click(button('Refresh'));
  expect(button('Stage')).toBeDefined();
});

it('renders zh-CN labels, actions and commit form strings', async () => {
  await render(session, undefined, 'zh-CN');
  const section = container.querySelector('section');
  expect(section?.getAttribute('aria-label')).toBe('暂存与提交面板');
  expect(section?.querySelector('strong')?.textContent).toBe('变更 · 1');
  for (const text of [
    '暂存',
    '提交暂存变更',
    '作者与提交者姓名',
    '我确认全部暂存变更',
  ]) {
    expect(section?.textContent).toContain(text);
  }
  expect(
    container.querySelector('button[aria-label="暂存 mixed"]'),
  ).not.toBeNull();
});

it('preserves an uncertain write retry when a manual Refresh fails with 409', async () => {
  await render();
  call.mockRejectedValueOnce(new Error('network'));
  await click(button('Stage'));
  expect(button('Retry request')).toBeDefined();
  call.mockRejectedValueOnce(
    Object.assign(new Error('read conflict'), { status: 409 }),
  );
  await click(button('Refresh'));
  expect(button('Retry request')).toBeDefined();
  await click(button('Retry request'));
  expect(call.mock.calls[3]?.[0]).toEqual(call.mock.calls[1]?.[0]);
});

it('keeps an in-flight stage and draft when unrelated stage permission is removed', async () => {
  await render(session, ['preview', 'stage', 'commit']);
  const pending = Promise.withResolvers<Result>();
  call.mockReturnValueOnce(pending.promise);
  const textarea = container.querySelector('textarea');
  if (!textarea) throw new Error(container.innerHTML);
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(textarea, 'draft');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button('Stage'));
  const signal = call.mock.calls[1]?.[1] as AbortSignal;
  await render(session, ['preview', 'commit']);
  expect(signal.aborted).toBe(false);
  await act(async () =>
    pending.resolve({ operation: 'stage', data: { v: 1, head: data.head } }),
  );
  expect(container.querySelector('textarea')?.value).toBe('draft');
});

it('hides an ungranted retry and sanitizes bidi and control characters in staged text', async () => {
  call.mockResolvedValueOnce({
    operation: 'preview',
    data: {
      ...data,
      head: '\u202eevilhead12',
      stagedPatch: '\u202eevil\u001b\n',
    },
  });
  await render();
  const text = container.querySelector('pre')?.textContent ?? '';
  expect(text).not.toContain('\u202e');
  expect(text).not.toContain('\u001b');
  expect(text).toContain('\\u202e');
  call.mockRejectedValueOnce(new Error('unknown'));
  await click(button('Stage'));
  expect(button('Retry request')).toBeDefined();
  await render(session, ['preview']);
  expect(button('Retry request')).toBeUndefined();
});

it('rejects duplicate preview file paths', () => {
  expect(isValidPreviewSnapshot(data)).toBe(true);
  const file = data.files[0];
  expect(
    isValidPreviewSnapshot({
      ...data,
      files: [file, { ...file, version: 'other' }],
    }),
  ).toBe(false);
});
