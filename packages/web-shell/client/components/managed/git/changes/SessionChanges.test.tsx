// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { SessionChanges, type Request, type Result } from './SessionChanges';

const changes = {
  operation: 'changes',
  data: {
    v: 1,
    baseCommit: 'a'.repeat(40),
    head: 'b'.repeat(40),
    snapshot: 'c'.repeat(64),
    files: [{ path: 'after', oldPath: 'before', status: 'R' }],
  },
} as const;
const result: Result = {
  operation: 'changes',
  data: { ...changes.data, files: [...changes.data.files] },
};
let host: HTMLDivElement;
let root: Root;
const call =
  vi.fn<(request: Request, signal: AbortSignal) => Promise<Result>>();
const button = (i: number) => host.querySelectorAll('button')[i];
const render = (sessionId = 'one') =>
  act(async () =>
    root.render(
      <I18nProvider language="en">
        <SessionChanges locator={{ sessionId }} call={call} />
      </I18nProvider>,
    ),
  );
beforeEach(() => {
  call.mockReset();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it('downloads the displayed rename chain snapshot without rendering patch contents', async () => {
  vi.useFakeTimers();
  const createObjectURL = vi.fn(() => 'blob:patch');
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {});
  call
    .mockResolvedValueOnce({
      operation: 'changes',
      data: {
        ...changes.data,
        files: [
          { status: 'R', oldPath: 'a', path: 'b' },
          { status: 'R', oldPath: 'b', path: 'c' },
          { status: 'A', path: 'a' },
        ],
      },
    })
    .mockResolvedValueOnce({
      operation: 'patch',
      data: { v: 1, patch: 'private bytes' },
    });
  await render();
  expect(
    [...host.querySelectorAll('li code')].map((el) => el.textContent),
  ).toEqual(['a → b', 'b → c', 'a']);
  expect(call.mock.calls[0][0]).toEqual({
    sessionId: 'one',
    operation: 'changes',
  });
  await act(async () => button(1).click());
  expect(call.mock.calls[1][0]).toEqual({
    sessionId: 'one',
    operation: 'patch',
    snapshot: changes.data.snapshot,
  });
  expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
  expect(click).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1000);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:patch');
  expect(host.textContent).not.toContain('private bytes');
});
it('aborts and drops a late download and late list after Session switches', async () => {
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {});
  vi.stubGlobal('URL', { createObjectURL: vi.fn(), revokeObjectURL: vi.fn() });
  let resolvePatch!: (reply: Result) => void;
  let resolveList!: (reply: Result) => void;
  call
    .mockResolvedValueOnce(result)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    )
    .mockResolvedValueOnce({
      operation: 'changes',
      data: { ...changes.data, files: [] },
    });
  await render();
  await act(async () => button(1).click());
  await render('two');
  expect(host.textContent).not.toContain('before');
  await render('three');
  await act(async () => {
    resolvePatch({ operation: 'patch', data: { v: 1, patch: 'late' } });
    resolveList(result);
  });
  expect(call.mock.calls[1][1].aborted).toBe(true);
  expect(call.mock.calls[2][1].aborted).toBe(true);
  expect(click).not.toHaveBeenCalled();
  expect(host.textContent).toContain('No net changes');
  expect(button(1).getAttribute('aria-disabled')).toBe('true');
});
it('redacts a stale patch failure and refreshes to a non-exportable binary list', async () => {
  call
    .mockResolvedValueOnce(result)
    .mockRejectedValueOnce(new Error('secret'))
    .mockResolvedValueOnce({
      operation: 'changes',
      data: { ...changes.data, files: [{ status: 'binary', path: 'image' }] },
    });
  await render();
  button(1).focus();
  await act(async () => button(1).click());
  expect(button(1).disabled).toBe(false);
  expect(button(1).getAttribute('aria-disabled')).toBe('true');
  expect(host.querySelector('[role=alert]')?.textContent).toContain(
    'Patch unavailable',
  );
  expect(host.textContent).toContain('before → after');
  expect(host.textContent).not.toContain('secret');
  expect(host.textContent).not.toContain('Session changes unavailable');
  button(0).focus();
  await act(async () => button(0).click());
  expect(document.activeElement).toBe(button(0));
  expect(host.textContent).toContain('image');
  expect(button(1).getAttribute('aria-disabled')).toBe('true');
});

it('keeps an in-flight download alive when only call identity changes', async () => {
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:patch'),
    revokeObjectURL: vi.fn(),
  });
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {});
  const typed =
    vi.fn<(request: Request, signal: AbortSignal) => Promise<Result>>();
  const replacement =
    vi.fn<(request: Request, signal: AbortSignal) => Promise<Result>>();
  let resolvePatch!: (reply: Result) => void;
  typed.mockResolvedValueOnce(result).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePatch = resolve;
      }),
  );
  await act(async () => {
    root.render(<SessionChanges locator={{ sessionId: 'one' }} call={typed} />);
  });
  await act(async () => button(1).click());
  const downloadSignal = typed.mock.calls[1][1];
  await act(async () => {
    root.render(
      <SessionChanges locator={{ sessionId: 'one' }} call={replacement} />,
    );
  });
  expect(replacement).not.toHaveBeenCalled();
  expect(downloadSignal.aborted).toBe(false);
  await act(async () => {
    resolvePatch({ operation: 'patch', data: { v: 1, patch: 'patch text' } });
  });
  expect(click).toHaveBeenCalledOnce();
  expect(button(1).getAttribute('aria-disabled')).toBe('false');
});

it('shows a generic error for malformed changes replies', async () => {
  const badPayloads = [
    {},
    { ...changes.data, baseCommit: undefined },
    { ...changes.data, baseCommit: 'bad' },
    { ...changes.data, head: null },
    { ...changes.data, v: 2 },
    { ...changes.data, snapshot: 'bad' },
    { ...changes.data, files: [{ path: 1, status: 'A' }] },
    { ...changes.data, files: [null] },
    {
      ...changes.data,
      files: [
        { path: 'dup', status: 'A' },
        { path: 'dup', status: 'M' },
      ],
    },
    {
      ...changes.data,
      files: [{ path: 'renamed', oldPath: '', status: 'R' }],
    },
    {
      ...changes.data,
      files: [{ path: 'renamed', oldPath: 1, status: 'R' }],
    },
  ];
  for (const [i, data] of badPayloads.entries()) {
    call.mockResolvedValueOnce({
      operation: 'changes',
      data,
    } as unknown as Result);
    await render(`session-${i}`);
    expect(host.querySelector('[role=alert]')).not.toBeNull();
    expect(button(1).getAttribute('aria-disabled')).toBe('true');
  }
});

it('drops late list and patch rejections after Session changes', async () => {
  let rejectPatch!: (reason: unknown) => void;
  let rejectList!: (reason: unknown) => void;
  call
    .mockResolvedValueOnce(result)
    .mockImplementationOnce(
      () => new Promise((_, reject) => (rejectPatch = reject)),
    )
    .mockImplementationOnce(
      () => new Promise((_, reject) => (rejectList = reject)),
    )
    .mockResolvedValueOnce({
      operation: 'changes',
      data: { ...changes.data, files: [] },
    });
  await render('one');
  await act(async () => button(1).click());
  await render('two');
  await render('three');
  await act(async () => {
    rejectPatch(new Error('late patch secret'));
    rejectList(new Error('late list secret'));
  });
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.textContent).toContain('No net changes');
  expect(host.textContent).not.toContain('secret');
});

it.each([
  { v: 2, patch: 'unverified' },
  { v: 1, patch: 'partial', truncated: true },
  { v: 1, patch: ' ' },
  { v: 1, patch: 'a\0b' },
  { v: 1, patch: 'a\ud800b' },
])('refuses an invalid patch %j', async (data) => {
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {});
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:patch'),
    revokeObjectURL: vi.fn(),
  });
  call.mockResolvedValueOnce(result).mockResolvedValueOnce({
    operation: 'patch',
    data,
  } as unknown as Result);
  await render();
  await act(async () => button(1).click());
  expect(click).not.toHaveBeenCalled();
  expect(host.textContent).toContain('before → after');
  expect(host.querySelector('[role=alert]')?.textContent).toContain(
    'Patch unavailable',
  );
});

it('re-enables download after Refresh replaces an export error with a text list', async () => {
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {});
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => 'blob:patch'),
    revokeObjectURL: vi.fn(),
  });
  call
    .mockResolvedValueOnce(result)
    .mockRejectedValueOnce(new Error('transient patch failure'))
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce({
      operation: 'patch',
      data: { v: 1, patch: 'patch text' },
    });
  await render();
  await act(async () => button(1).click());
  expect(button(1).getAttribute('aria-disabled')).toBe('true');
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  await act(async () => button(0).click());
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(button(1).getAttribute('aria-disabled')).toBe('false');
  await act(async () => button(1).click());
  expect(click).toHaveBeenCalledOnce();
});

it('deduplicates downloads triggered within the same tick', async () => {
  call
    .mockResolvedValueOnce(result)
    .mockImplementation(() => new Promise(() => {}));
  await render();
  await act(async () => {
    button(1).click();
    button(1).click();
    button(1).click();
  });
  expect(
    call.mock.calls.filter(([request]) => request.operation === 'patch'),
  ).toHaveLength(1);
});

it('escapes newline spoofing in file paths instead of rendering phantom rows', async () => {
  call.mockResolvedValueOnce({
    operation: 'changes',
    data: {
      ...result.data,
      files: [{ path: 'real.ts\nD secret.ts', status: 'A' }],
    },
  });
  await render();
  const text = host.querySelector(
    '[aria-label="Session changes"]',
  )!.textContent!;
  expect(text).not.toContain('\nD secret.ts');
  expect(text).toContain('real.ts');
});

it('refuses an all-zero baseCommit from a direct caller', async () => {
  call.mockResolvedValueOnce({
    operation: 'changes',
    data: { ...result.data, baseCommit: '0'.repeat(40) },
  });
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'Session changes unavailable',
  );
});

it('escapes zero-width and bidi mark characters in displayed paths', async () => {
  call.mockResolvedValueOnce({
    operation: 'changes',
    data: {
      ...result.data,
      files: [
        { path: 'a\u200fb', status: 'A' },
        { path: 'b\u200bb', status: 'A' },
      ],
    },
  });
  await render();
  const text = host.querySelector(
    '[aria-label="Session changes"]',
  )!.textContent!;
  expect(text).not.toContain('a\u200fb');
  expect(text).not.toContain('b\u200bb');
  expect(text).toContain('a\\u200fb');
  expect(text).toContain('b\\u200bb');
});

it('does not treat a 500 spoofing workspace_git_too_large as a size limit', async () => {
  call.mockRejectedValueOnce(
    Object.assign(new Error('boom'), {
      status: 500,
      code: 'workspace_git_too_large',
    }),
  );
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    'Session changes unavailable. Refresh to try again.',
  );
});
