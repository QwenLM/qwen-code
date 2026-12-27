// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
    root.render(<SessionChanges locator={{ sessionId }} call={call} />),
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
it('downloads only the displayed snapshot without rendering patch contents', async () => {
  vi.useFakeTimers();
  const createObjectURL = vi.fn(() => 'blob:patch');
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {});
  call.mockResolvedValueOnce(result).mockResolvedValueOnce({
    operation: 'patch',
    data: { v: 1, patch: 'private bytes' },
  });
  await render();
  expect(host.textContent).toContain('before → after');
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
  expect(button(1).disabled).toBe(true);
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
  await act(async () => button(1).click());
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  expect(host.textContent).not.toContain('secret');
  expect(button(1).disabled).toBe(true);
  button(0).focus();
  await act(async () => button(0).click());
  expect(document.activeElement).toBe(button(0));
  expect(host.textContent).toContain('image');
  expect(button(1).disabled).toBe(true);
});
