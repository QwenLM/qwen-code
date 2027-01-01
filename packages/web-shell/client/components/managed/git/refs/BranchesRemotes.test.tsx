// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BranchesRemotes,
  isValidRefsSnapshot,
  type Request,
  type Result,
} from './BranchesRemotes';
import { I18nProvider, type WebShellLanguage } from '@/i18n';

const locator = { workspaceId: 'workspace', cwdRelative: 'repo' };
const head = 'a'.repeat(40);
const data = {
  v: 1 as const,
  target: 'opaque',
  head,
  refsVersion: 'version',
  branches: [
    {
      name: 'main',
      current: true,
      occupied: false,
      oid: head,
      upstream: 'origin/main',
      ahead: 0,
      behind: 2,
    },
    { name: 'topic', current: false, occupied: false, oid: head },
    {
      name: 'busy',
      current: false,
      occupied: true,
      oid: head,
      upstream: 'origin/busy',
    },
  ],
  remotes: [{ name: 'origin' }],
};
const call =
  vi.fn<(request: Request, signal: AbortSignal) => Promise<Result>>();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  call
    .mockReset()
    .mockImplementation(
      async ({ operation }): Promise<Result> =>
        operation === 'refs'
          ? { operation, data }
          : { operation, data: { head, v: 1 } },
    );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
function button(text: string) {
  const el = Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === text,
  );
  if (!el) throw new Error(text);
  return el;
}
async function click(label: string) {
  await act(async () => button(label).click());
}
async function fill(label: string, value: string) {
  const el = container.querySelector<HTMLInputElement>(
    `[aria-label="${label}"]`,
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const render = async (
  target = locator,
  gitOperations = [
    'refs',
    'createBranch',
    'switchBranch',
    'addRemote',
    'setRemote',
    'removeRemote',
  ],
  language: WebShellLanguage = 'en',
  switchDisabled = false,
) =>
  act(async () =>
    root.render(
      <I18nProvider language={language}>
        <BranchesRemotes
          gitOperations={gitOperations}
          locator={target}
          switchDisabled={switchDisabled}
          call={call}
        />
      </I18nProvider>,
    ),
  );
it('shows known and unknown counters and guards writes with the current locator and snapshot', async () => {
  await render();
  expect(container.textContent).toContain('Ahead 0 · Behind 2');
  expect(container.textContent).toContain('Ahead — · Behind —');
  expect(container.textContent).toContain('No upstream');
  expect(container.textContent).toContain('URL hidden');
  expect(container.querySelector('[aria-label="Switch to busy"]')).toBeNull();
  await click('Switch');
  expect(call).toHaveBeenCalledTimes(1);
  await click('Confirm');
  expect(call.mock.calls[1][0]).toEqual({
    ...locator,
    operation: 'switchBranch',
    name: 'topic',
    expectedHead: head,
    target: data.target,
    refsVersion: data.refsVersion,
    requestId: expect.any(String),
  });
  expect(call.mock.calls[2][0]).toEqual({ ...locator, operation: 'refs' });
  await fill('New branch', 'next');
  await click('Create branch');
  await click('Confirm');
  expect(call.mock.calls[3][0]).toMatchObject({
    operation: 'createBranch',
    name: 'next',
  });
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(button('Refresh')),
  );
});
it('cancels via Escape with focus restoration and confirms each remote write', async () => {
  await render();
  const opener = button('Remove remote');
  opener.focus();
  await click('Remove remote');
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  expect(call).toHaveBeenCalledTimes(1);
  await click('Remove remote');
  await click('Confirm');
  expect(call.mock.calls[1][0]).toMatchObject({
    operation: 'removeRemote',
    name: 'origin',
  });
  const url = 'https://github.com/example/repo';
  for (const [name, label, operation] of [
    ['origin', 'Update remote', 'setRemote'],
    ['new', 'Add remote', 'addRemote'],
  ]) {
    await fill('Remote name', name);
    await fill('GitHub URL', 'https://github.com/a--b/repo');
    expect(button(label).disabled).toBe(true);
    await fill('GitHub URL', url);
    const before = call.mock.calls.length;
    await click(label);
    expect(call).toHaveBeenCalledTimes(before);
    await click('Confirm');
    expect(call.mock.calls[before][0]).toMatchObject({ operation, name, url });
  }
});
it('aborts and discards stale reads on target change and blocks session switches', async () => {
  let finish!: (result: Result) => void;
  call.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <BranchesRemotes
          gitOperations={[
            'refs',
            'createBranch',
            'switchBranch',
            'addRemote',
            'setRemote',
            'removeRemote',
          ]}
          locator={{ sessionId: 's' }}
          call={call}
        />
      </I18nProvider>,
    ),
  );
  expect(call.mock.calls[0][1].aborted).toBe(true);
  await act(async () =>
    finish({ operation: 'refs', data: { ...data, branches: [] } }),
  );
  expect(button('Switch').disabled).toBe(true);
  expect(call.mock.calls[1][0]).toEqual({ sessionId: 's', operation: 'refs' });
});
it.each(['success', 'failure', 'write'])(
  'respects focus moved during %s',
  async (mode) => {
    await render();
    const next = document.body.appendChild(document.createElement('button'));
    try {
      const pending = Promise.withResolvers<Result>();
      call.mockReturnValueOnce(pending.promise);
      if (mode === 'write') {
        await click('Switch');
        await click('Confirm');
        await vi.waitFor(() =>
          expect(document.querySelector('[role=alertdialog]')).toBeNull(),
        );
      } else await click('Refresh');
      next.focus();
      await act(async () => {
        if (mode === 'success') pending.resolve({ operation: 'refs', data });
        else pending.reject(new Error());
      });
      expect(document.activeElement).toBe(next);
      if (mode === 'write') {
        await click('Retry request');
        expect(call.mock.calls[2][0]).toEqual(call.mock.calls[1][0]);
      }
    } finally {
      next.remove();
    }
  },
);

it('ignores late write success after changing workspace', async () => {
  await render();
  const late = Promise.withResolvers<Result>();
  call.mockReturnValueOnce(late.promise);
  await click('Switch');
  await click('Confirm');
  await render({ ...locator, workspaceId: 'other' });
  expect(call.mock.calls[1][1].aborted).toBe(true);
  await act(async () =>
    late.resolve({ operation: 'switchBranch', data: { head, v: 1 } }),
  );
  expect(call).toHaveBeenCalledTimes(3);
  expect(call.mock.calls[2][0]).toMatchObject({
    operation: 'refs',
    workspaceId: 'other',
  });
});

it('blocks invalid worker fields before confirmation', async () => {
  await render();
  for (const name of [
    'HEAD',
    'a..b',
    'a/.b',
    'x.lock',
    'a b',
    'x//b',
    'topic/',
    '-x',
    'a'.repeat(201),
  ]) {
    await fill('New branch', name);
    expect.soft(button('Create branch').disabled, name).toBe(true);
  }
  await fill('New branch', 'feature/ok');
  expect(button('Create branch').disabled).toBe(false);
  await fill('Remote name', 'r.r');
  await fill('GitHub URL', 'https://github.com/a/repo');
  expect.soft(button('Add remote').disabled).toBe(true);
  await fill('Remote name', 'upstream');
  for (const path of [
    '_a/repo',
    'a/.repo',
    'a-/repo',
    'a/' + 'x'.repeat(101),
  ]) {
    await fill('GitHub URL', 'https://github.com/' + path);
    expect.soft(button('Add remote').disabled, path).toBe(true);
  }
});

it('discards stale guards on failure without exposing diagnostics or replaying writes', async () => {
  await render();
  call.mockRejectedValueOnce(new Error('private detail'));
  await click('Switch');
  expect(call).toHaveBeenCalledTimes(1);
  await click('Confirm');
  expect(container.textContent).not.toContain('private detail');
  expect(container.querySelector('[role=alert]')).not.toBeNull();
  expect(container.querySelector('fieldset')).toBeNull();
  await click('Refresh');
  expect(call.mock.calls[2][0].operation).toBe('refs');
});

it('sanitizes branch and confirmation text and suppresses deterministic retries', async () => {
  call.mockResolvedValueOnce({
    operation: 'refs',
    data: {
      ...data,
      branches: [
        {
          ...data.branches[0],
          name: 'feat/\u202e\u200e\u061cevil',
          oid: '\u202e12345678',
          upstream: 'origin/\u202e\u200fup',
        },
        data.branches[1],
      ],
    },
  });
  await render(locator, ['refs', 'createBranch']);
  expect(container.textContent).not.toContain('\u202e');
  expect(container.textContent).not.toContain('\u200e');
  expect(container.textContent).not.toContain('\u200f');
  expect(container.textContent).not.toContain('\u061c');
  expect(container.textContent).toContain('\\u200e');
  expect(container.textContent).toContain('\\u200f');
  expect(container.textContent).toContain('\\u061c');
  expect(container.textContent).toContain('\\u202e');
  await fill('New branch', 'topic');
  await click('Create branch');
  expect(document.querySelector('[role=alertdialog]')?.textContent).toContain(
    'topic',
  );
  await click('Cancel');
  call.mockRejectedValueOnce(
    Object.assign(new Error('bad request'), { status: 400 }),
  );
  await render(locator, ['refs', 'createBranch']);
  await click('Create branch');
  await click('Confirm');
  expect(buttonIfPresent('Retry request')).toBeUndefined();
});

it('rejects negative or fractional ahead and behind counts', () => {
  for (const bad of [-1, 1.5, NaN]) {
    expect(
      isValidRefsSnapshot({
        ...data,
        branches: [{ ...data.branches[0], ahead: bad }],
      }),
    ).toBe(false);
  }
  expect(
    isValidRefsSnapshot({
      ...data,
      branches: [{ ...data.branches[0], ahead: 0, behind: 2 }],
    }),
  ).toBe(true);
});

it('keeps branch form state when an unrelated switch grant is removed', async () => {
  await render();
  await fill('New branch', 'keep-me');
  const calls = call.mock.calls.length;
  await render(locator, ['refs', 'createBranch']);
  expect(
    container.querySelector<HTMLInputElement>('[aria-label="New branch"]')
      ?.value,
  ).toBe('keep-me');
  expect(call.mock.calls).toHaveLength(calls);
});

it('renders zh-CN labels, controls and accessible names in the refs panel', async () => {
  await render(locator, undefined, 'zh-CN');
  const section = container.querySelector('section');
  expect(section?.getAttribute('aria-label')).toBe('分支与远端');
  expect(
    Array.from(section?.querySelectorAll('h3') ?? []).map((h) => h.textContent),
  ).toEqual(['分支', '远端']);
  for (const label of ['创建分支', '移除远端', '刷新']) {
    expect(section?.textContent).toContain(label);
  }
  expect(container.querySelector('[aria-label="新分支"]')).not.toBeNull();
  await fill('新分支', 'topic');
  const createButton = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent === '创建分支',
  );
  await act(async () => createButton!.click());
  expect(document.querySelector('[role=alertdialog]')).not.toBeNull();
  expect(document.querySelector('[role=alertdialog]')?.textContent).toContain(
    '？',
  );
});

it('explains names that fall outside the managed server grammar instead of silently disabling', async () => {
  call.mockResolvedValueOnce({
    operation: 'refs',
    data: {
      ...data,
      branches: [
        {
          ...data.branches[0],
          name: 'fix#123',
          current: false,
          occupied: false,
        },
        data.branches[1],
      ],
      remotes: [{ name: 'gh.fork', url: 'https://github.com/a/b' }],
    },
  });
  await render();
  expect(container.textContent).toContain(
    'outside the managed Git API grammar',
  );
  const removeButtons = Array.from(container.querySelectorAll('button')).filter(
    (b) => b.textContent === 'Remove remote',
  );
  expect(removeButtons).toHaveLength(1);
  expect(removeButtons[0]?.disabled).toBe(true);
});

it('clears branch drafts when a failed refresh is followed by a new target binding', async () => {
  call
    .mockReset()
    .mockResolvedValueOnce({
      operation: 'refs',
      data: { ...data, target: 't1', refsVersion: 'v1' },
    })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      operation: 'refs',
      data: { ...data, target: 't2', refsVersion: 'v2' },
    });
  await render();
  await fill('New branch', 'draft-branch');
  await click('Refresh');
  await vi.waitFor(() =>
    expect(container.querySelector('fieldset')).toBeNull(),
  );
  await click('Refresh');
  await vi.waitFor(() =>
    expect(container.querySelector('[aria-label="New branch"]')).not.toBeNull(),
  );
  expect(
    container.querySelector<HTMLInputElement>('[aria-label="New branch"]')
      ?.value,
  ).toBe('');
});

it('keeps an open switch confirmation disabled when switchDisabled turns true', async () => {
  await render(locator, undefined, 'en', false);
  await click('Switch');
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull(),
  );
  expect(button('Confirm').disabled).toBe(false);
  await render(locator, undefined, 'en', true);
  await vi.waitFor(() => expect(button('Confirm').disabled).toBe(true));
  await click('Confirm');
  expect(call.mock.calls.some(([r]) => r.operation === 'switchBranch')).toBe(
    false,
  );
});

it('keeps revoked confirmation mounted with Confirm disabled and never reopens it after restore', async () => {
  await render(locator, ['refs', 'createBranch']);
  await fill('New branch', 'draft-branch');
  await click('Create branch');
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull(),
  );
  expect(button('Confirm').disabled).toBe(false);

  await render(locator, ['refs']);
  await vi.waitFor(() => {
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(button('Confirm').disabled).toBe(true);
  });
  expect(call.mock.calls.some(([r]) => r.operation === 'createBranch')).toBe(
    false,
  );

  await click('Cancel');
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alertdialog"]')).toBeNull(),
  );
  await vi.waitFor(() =>
    expect(document.activeElement?.textContent).toBe('Refresh'),
  );

  await render(locator, ['refs', 'createBranch']);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(call.mock.calls.some(([r]) => r.operation === 'createBranch')).toBe(
    false,
  );
});

it('shows URL format help when typed URL is outside GitHub HTTPS grammar', async () => {
  await render();
  await fill('GitHub URL', 'http://example.test/not-https');
  expect(container.textContent).toContain('Use a GitHub HTTPS URL');
});

it('preserves in-flight refs write and original requestId retry when refs grant narrows', async () => {
  await render(locator, ['refs', 'createBranch']);
  await fill('New branch', 'next');
  await click('Create branch');
  let rejectWrite!: (error: Error) => void;
  let writeSignal: AbortSignal | undefined;
  call.mockImplementationOnce(async (_request, signal) => {
    writeSignal = signal;
    return new Promise((_resolve, reject) => {
      rejectWrite = reject;
    });
  });
  await click('Confirm');
  const firstRequest = call.mock.calls.find(
    ([r]) => r.operation === 'createBranch',
  )![0];
  await render(locator, ['createBranch']);
  expect(container.querySelector('section')).toBeNull();
  expect(writeSignal?.aborted).toBe(false);
  await act(async () => rejectWrite(new TypeError('network lost')));
  await render(locator, ['refs', 'createBranch']);
  await vi.waitFor(() => expect(button('Retry request')).toBeDefined());
  call.mockResolvedValueOnce({
    operation: 'createBranch',
    data: { head, v: 1 },
  });
  await click('Retry request');
  await vi.waitFor(() => {
    const createCalls = call.mock.calls.filter(
      ([r]) => r.operation === 'createBranch',
    );
    expect(createCalls).toHaveLength(2);
    expect(createCalls[1]![0]).toEqual(firstRequest);
  });
});

function buttonIfPresent(text: string) {
  return Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === text,
  );
}
