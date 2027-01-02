// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useSidebarCreations, useWorkspaceCreations } from './PendingSessions';
import styles from './WebShellSidebar.module.css';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const initialProps = {
  client: {} as DaemonClient,
  cwd: '/project',
  source: 'default',
  catalog: [] as DaemonSessionSummary[],
};

function useRows({ client, cwd, source, catalog }: typeof initialProps) {
  const { begin, creations } = useSidebarCreations(client);
  return { begin, ...useWorkspaceCreations(creations, cwd, source, catalog) };
}

it('tracks the current submission without making pending rows actionable', () => {
  vi.useFakeTimers();
  const token = Symbol();
  const { result, rerender } = renderHook(
    (active: symbol | undefined) => {
      const { begin, creations } = useSidebarCreations(
        initialProps.client,
        active,
      );
      const { pending } = useWorkspaceCreations(
        creations,
        '/project',
        'default',
        [],
        true,
      );
      return { begin, pending };
    },
    { initialProps: token as symbol | undefined },
  );
  act(() => {
    result.current.begin('/project', 'default', 'Same', token);
    result.current.begin('/project', 'default', 'Same', Symbol());
  });
  const view = render(<>{result.current.pending}</>);
  const [other, current] = view.getAllByRole('status');
  expect(other?.hasAttribute('aria-current')).toBe(false);
  expect(current?.getAttribute('aria-current')).toBe('page');
  expect(current?.classList.contains(styles.detailedRow)).toBe(true);
  expect(current?.querySelector(`.${styles.sessionMetaSlot}`)).not.toBeNull();
  expect(current?.hasAttribute('tabindex')).toBe(false);
  expect(view.queryByRole('button')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(249);
  });
  expect(view.container.querySelector('svg')).toBeNull();
  rerender(undefined);
  view.rerender(<>{result.current.pending}</>);
  expect(view.container.querySelector('[aria-current]')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(view.container.querySelectorAll('svg')).toHaveLength(2);
  view.unmount();
});

it('replaces a disabled placeholder before the catalog catches up', () => {
  const { result, rerender } = renderHook(useRows, { initialProps });
  let request!: ReturnType<typeof result.current.begin>;
  act(() => {
    request = result.current.begin('/project', 'default', 'Draft');
  });
  const view = render(<>{result.current.pending}</>);
  expect(view.getByRole('status').getAttribute('aria-disabled')).toBe('true');
  expect(view.getByRole('status').textContent).toBe('Draft');
  expect(result.current.sessions).toHaveLength(0);
  act(() => request.allocated('new'));
  rerender({ ...initialProps, catalog: [] });
  expect(result.current.pending).toBeNull();
  expect(result.current.sessions.map((row) => row.sessionId)).toEqual(['new']);
  const server = {
    sessionId: 'new',
    workspaceCwd: '/project',
    displayName: 'Renamed',
  };
  rerender({ ...initialProps, catalog: [server] });
  expect(result.current.sessions).toEqual([server]);
  rerender(initialProps);
  expect(result.current.sessions).toHaveLength(0);
});

it('isolates concurrent attempts by client, workspace, source and key', () => {
  const { result, rerender } = renderHook(useRows, { initialProps });
  let first!: ReturnType<typeof result.current.begin>;
  let second!: typeof first;
  act(() => {
    first = result.current.begin('/project', 'default', 'Same');
    second = result.current.begin('/project', 'default', 'Same');
  });
  expect(result.current.pending).toHaveLength(2);
  act(() => first.cancel());
  expect(result.current.pending).toHaveLength(1);
  rerender({ ...initialProps, cwd: '/other' });
  expect(result.current.pending).toBeNull();
  act(() => second.allocated('real'));
  expect(result.current.sessions).toHaveLength(0);
  rerender({ ...initialProps, source: 'channel' });
  expect(result.current.sessions).toHaveLength(0);
  rerender({ ...initialProps, client: {} as DaemonClient });
  expect(result.current.sessions).toHaveLength(0);
  rerender(initialProps);
  expect(result.current.sessions.map((row) => row.sessionId)).toEqual(['real']);
  act(() => second.cancel());
  expect(result.current.sessions).toHaveLength(0);
});

it('does not mark a pending row without a token as current', () => {
  const { result } = renderHook(
    (active: symbol | undefined) => {
      const { begin, creations } = useSidebarCreations(
        initialProps.client,
        active,
      );
      const { pending } = useWorkspaceCreations(
        creations,
        '/project',
        'default',
        [],
      );
      return { begin, pending };
    },
    { initialProps: undefined as symbol | undefined },
  );
  act(() => {
    result.current.begin('/project', 'default', 'No token');
  });
  const view = render(<>{result.current.pending}</>);
  expect(view.getByRole('status').hasAttribute('aria-current')).toBe(false);
  view.unmount();
});

it('keeps the spinner visible when a pending row remounts after the delay', () => {
  vi.useFakeTimers();
  const { result } = renderHook(useRows, { initialProps });
  act(() => {
    result.current.begin('/project', 'default', 'Slow');
  });
  const view = render(<>{result.current.pending}</>);
  act(() => {
    vi.advanceTimersByTime(300);
  });
  expect(view.container.querySelectorAll('svg')).toHaveLength(1);
  view.unmount();
  const remounted = render(<>{result.current.pending}</>);
  expect(remounted.container.querySelectorAll('svg')).toHaveLength(1);
  remounted.unmount();
});

it('keeps the original spinner deadline when a pending row remounts early', () => {
  vi.useFakeTimers();
  const { result } = renderHook(useRows, { initialProps });
  act(() => {
    result.current.begin('/project', 'default', 'Slow');
  });
  const view = render(<>{result.current.pending}</>);
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(view.container.querySelector('svg')).toBeNull();
  view.unmount();
  const remounted = render(<>{result.current.pending}</>);
  act(() => {
    vi.advanceTimersByTime(149);
  });
  expect(remounted.container.querySelector('svg')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(remounted.container.querySelectorAll('svg')).toHaveLength(1);
  remounted.unmount();
});

it('reserves the touch two-line layout for pending rows', () => {
  const { result } = renderHook(() => {
    const { begin, creations } = useSidebarCreations(initialProps.client);
    const { pending } = useWorkspaceCreations(
      creations,
      '/project',
      'default',
      [],
      false,
      true,
    );
    return { begin, pending };
  });
  act(() => {
    result.current.begin('/project', 'default', 'Touch', undefined, true);
  });
  const view = render(<>{result.current.pending}</>);
  const row = view.getByRole('status');
  expect(row.classList.contains(styles.sessionRowTwoLine)).toBe(true);
  expect(
    row.querySelector(`.${styles.sessionSecondaryMetaPlaceholder}`),
  ).not.toBeNull();
  view.unmount();
});

it('keeps touch placeholders single-line when no secondary meta is expected', () => {
  const { result } = renderHook(() => {
    const { begin, creations } = useSidebarCreations(initialProps.client);
    const { pending } = useWorkspaceCreations(
      creations,
      '/project',
      'default',
      [],
      false,
      true,
    );
    return { begin, pending };
  });
  act(() => {
    result.current.begin('/project', 'default', 'Compact');
  });
  const view = render(<>{result.current.pending}</>);
  const row = view.getByRole('status');
  expect(row.classList.contains(styles.sessionRowTwoLine)).toBe(false);
  expect(row.querySelector(`.${styles.sessionSecondaryMeta}`)).toBeNull();
  view.unmount();
});

it('expires unconfirmed rows from allocation, not submission', () => {
  vi.useFakeTimers();
  const { result } = renderHook(useRows, { initialProps });
  let request!: ReturnType<typeof result.current.begin>;
  act(() => {
    request = result.current.begin('/project', 'default', 'Slow');
  });
  act(() => {
    vi.advanceTimersByTime(31_000);
    request.allocated('slow');
  });
  expect(result.current.sessions).toHaveLength(1);
  act(() => {
    vi.advanceTimersByTime(30_000);
  });
  expect(result.current.sessions).toHaveLength(0);
});
