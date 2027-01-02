// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseWorkspaceFileLink,
  resolveWorkspaceFileLinkCandidates,
  useWorkspaceFileLinkHandler,
  type UseWorkspaceFileLinkHandlerOptions,
  type WorkspaceFileLinkHandler,
} from './workspace-file-link';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.clearAllMocks();
});

type TestOptions = Omit<UseWorkspaceFileLinkHandlerOptions, 'onFailure'> &
  Partial<Pick<UseWorkspaceFileLinkHandlerOptions, 'onFailure'>>;

function mountHandler(options: TestOptions) {
  let latest: WorkspaceFileLinkHandler | null = null;
  function Harness({ opts }: { opts: UseWorkspaceFileLinkHandlerOptions }) {
    const handler = useWorkspaceFileLinkHandler(opts);
    useEffect(() => {
      latest = handler;
    });
    latest = handler;
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  function rerender(next: TestOptions) {
    act(() => {
      root.render(
        createElement(Harness, { opts: { onFailure: vi.fn(), ...next } }),
      );
    });
  }
  rerender(options);
  const entry = { root, container };
  mounted.push(entry);
  return {
    rerender,
    get current() {
      return latest;
    },
    unmount() {
      const idx = mounted.indexOf(entry);
      if (idx !== -1) mounted.splice(idx, 1);
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe('parseWorkspaceFileLink', () => {
  it('parses relative and POSIX-absolute local file links', () => {
    expect(
      parseWorkspaceFileLink(
        '.qwen/e2e-tests/s1-preview-35849/desktop-history.png',
      ),
    ).toEqual({
      path: '.qwen/e2e-tests/s1-preview-35849/desktop-history.png',
      isAbsolute: false,
    });
    expect(parseWorkspaceFileLink('./docs/guide.md#section-1')).toEqual({
      path: './docs/guide.md',
      isAbsolute: false,
    });
    expect(parseWorkspaceFileLink('src/app.ts?raw=1#L12')).toEqual({
      path: 'src/app.ts',
      isAbsolute: false,
    });
    expect(parseWorkspaceFileLink('screenshots/my%20shot.png')).toEqual({
      path: 'screenshots/my shot.png',
      isAbsolute: false,
    });
    expect(parseWorkspaceFileLink('screenshots\\my%20shot.png')?.path).toBe(
      'screenshots/my shot.png',
    );
    expect(parseWorkspaceFileLink('%E6%88%AA%E5%9B%BE/demo.png')).toEqual({
      path: '截图/demo.png',
      isAbsolute: false,
    });
    expect(parseWorkspaceFileLink('shots/100%_ok.png')).toEqual({
      path: 'shots/100%_ok.png',
      isAbsolute: false,
    });
    expect(parseWorkspaceFileLink('/home/user/repo/shot.png')).toEqual({
      path: '/home/user/repo/shot.png',
      isAbsolute: true,
    });
  });

  it('rejects external schemes, anchors, directories, and unsafe paths', () => {
    for (const bad of [
      undefined,
      '',
      '   ',
      '#heading',
      '?tab=files',
      '//evil.example/a.png',
      '%2F%2Fevil.example/a.png',
      'https://example.com/a.png',
      'http://localhost:3000/a.png',
      'mailto:test@example.com',
      'javascript:alert(1)',
      'data:image/png;base64,AAA',
      'file:///etc/passwd',
      'qwen-session://abc',
      'tel:+123456789',
      'dir/',
      '/',
      '.',
      '..',
      'sub/.',
      'sub/..',
      'bad\u0000path.png',
    ]) {
      expect(
        parseWorkspaceFileLink(bad),
        `expected null for ${bad}`,
      ).toBeNull();
    }
  });
});

describe('resolveWorkspaceFileLinkCandidates', () => {
  const WS = '/workspace/demo';
  const WT = '/workspace/demo/.qwen/worktrees/eager-leaf-620e74';

  it('resolves worktree-relative links with workspace-root fallback', () => {
    const parsed = parseWorkspaceFileLink(
      '.qwen/e2e-tests/s1-preview-35849/desktop-history.png',
    )!;
    expect(
      resolveWorkspaceFileLinkCandidates(parsed, {
        workspaceCwd: WS,
        baseCwd: WT,
      }),
    ).toEqual([
      '.qwen/worktrees/eager-leaf-620e74/.qwen/e2e-tests/s1-preview-35849/desktop-history.png',
      '.qwen/e2e-tests/s1-preview-35849/desktop-history.png',
    ]);
  });

  it('resolves single candidate when not in a worktree', () => {
    const parsed = parseWorkspaceFileLink('./docs/readme.md#top')!;
    expect(
      resolveWorkspaceFileLinkCandidates(parsed, { workspaceCwd: WS }),
    ).toEqual(['docs/readme.md']);
  });

  it('keeps external worktree absolute paths and falls back to workspace root', () => {
    const parsed = parseWorkspaceFileLink('.qwen/e2e-tests/shot.png')!;
    expect(
      resolveWorkspaceFileLinkCandidates(parsed, {
        workspaceCwd: WS,
        baseCwd: '/tmp/worktrees/wt-1',
      }),
    ).toEqual([
      '/tmp/worktrees/wt-1/.qwen/e2e-tests/shot.png',
      '.qwen/e2e-tests/shot.png',
    ]);
  });

  it('maps in-workspace absolute paths to workspace-relative paths and ignores outside absolute paths', () => {
    const inside = parseWorkspaceFileLink(
      `${WT}/.qwen/e2e-tests/s1-preview-35849/desktop-history.png`,
    )!;
    expect(
      resolveWorkspaceFileLinkCandidates(inside, {
        workspaceCwd: WS,
        baseCwd: WT,
      }),
    ).toEqual([
      '.qwen/worktrees/eager-leaf-620e74/.qwen/e2e-tests/s1-preview-35849/desktop-history.png',
    ]);

    expect(
      resolveWorkspaceFileLinkCandidates(parseWorkspaceFileLink('/docs/api')!, {
        workspaceCwd: WS,
      }),
    ).toEqual([]);
    expect(
      resolveWorkspaceFileLinkCandidates(
        parseWorkspaceFileLink(`${WS}-evil/secret.png`)!,
        { workspaceCwd: WS },
      ),
    ).toEqual([]);
  });

  it('blocks directory traversal escaping workspace and worktree', () => {
    expect(
      resolveWorkspaceFileLinkCandidates(
        parseWorkspaceFileLink('..\\..\\..\\..\\..\\..\\outside.png')!,
        { workspaceCwd: WS, baseCwd: WT },
      ),
    ).toEqual([]);
    expect(
      resolveWorkspaceFileLinkCandidates(
        parseWorkspaceFileLink('../../../../../../etc/passwd')!,
        { workspaceCwd: WS, baseCwd: WT },
      ),
    ).toEqual([]);
    expect(
      resolveWorkspaceFileLinkCandidates(
        parseWorkspaceFileLink('%2e%2e/%2e%2e/secret.png')!,
        { workspaceCwd: WS },
      ),
    ).toEqual([]);
    expect(
      resolveWorkspaceFileLinkCandidates(parseWorkspaceFileLink('a.png')!, {
        workspaceCwd: undefined,
      }),
    ).toEqual([]);
  });

  it('supports Windows drive workspace and worktree roots', () => {
    const parsed = parseWorkspaceFileLink('.qwen/e2e-tests/shot.png')!;
    expect(
      resolveWorkspaceFileLinkCandidates(parsed, {
        workspaceCwd: 'C:\\Users\\dev\\repo',
        baseCwd: 'c:\\users\\dev\\repo\\.qwen\\worktrees\\wt-1',
      }),
    ).toEqual([
      '.qwen/worktrees/wt-1/.qwen/e2e-tests/shot.png',
      '.qwen/e2e-tests/shot.png',
    ]);
    expect(
      resolveWorkspaceFileLinkCandidates(parseWorkspaceFileLink('/docs/api')!, {
        workspaceCwd: 'C:\\Users\\dev\\repo',
      }),
    ).toEqual([]);
  });
});

describe('useWorkspaceFileLinkHandler', () => {
  const WS = '/repo';
  const WT = '/repo/.qwen/worktrees/wt-1';

  const missing = { status: 404, body: { errorKind: 'path_not_found' } };

  it('requires a workspace, an opener and a stat action', () => {
    const noWs = mountHandler({
      workspaceCwd: undefined,
      stat: vi.fn(),
      onOpenFile: vi.fn(),
    });
    expect(noWs.current).toBeNull();

    const noOpen = mountHandler({
      workspaceCwd: WS,
      stat: vi.fn(),
      onOpenFile: undefined,
    });
    expect(noOpen.current).toBeNull();
    expect(
      mountHandler({ workspaceCwd: WS, onOpenFile: vi.fn() }).current,
    ).toBeNull();
  });

  it('checks a single candidate before opening it', async () => {
    const stat = vi.fn(async () => ({ type: 'file' }));
    const onOpenFile = vi.fn();
    const h = mountHandler({ workspaceCwd: WS, stat, onOpenFile });

    const link = parseWorkspaceFileLink('docs/shot.png')!;
    expect(h.current?.canOpen(link)).toBe(true);
    expect(h.current?.open(link)).toBe(true);
    expect(stat).toHaveBeenCalledWith('docs/shot.png');
    expect(onOpenFile).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(onOpenFile).toHaveBeenCalledWith({
      name: 'shot.png',
      workspacePath: 'docs/shot.png',
    });
  });

  it('prefers the worktree candidate and falls back to workspace root when missing', async () => {
    const stat = vi.fn(async (p: string) => {
      if (p === '.qwen/worktrees/wt-1/in-wt.png') return { type: 'file' };
      if (p === 'only-in-root.png') return { type: 'file' };
      throw missing;
    });
    const onOpenFile = vi.fn();
    const h = mountHandler({ workspaceCwd: WS, baseCwd: WT, stat, onOpenFile });

    h.current!.open(parseWorkspaceFileLink('in-wt.png')!);
    await vi.waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        name: 'in-wt.png',
        workspacePath: '.qwen/worktrees/wt-1/in-wt.png',
      }),
    );

    onOpenFile.mockClear();
    h.current!.open(parseWorkspaceFileLink('only-in-root.png')!);
    await vi.waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        name: 'only-in-root.png',
        workspacePath: 'only-in-root.png',
      }),
    );
  });

  it('reports a missing file once after checking both candidates', async () => {
    const stat = vi.fn().mockRejectedValue(missing);
    const onOpenFile = vi.fn();
    const onFailure = vi.fn();
    const h = mountHandler({
      workspaceCwd: WS,
      baseCwd: WT,
      stat,
      onOpenFile,
      onFailure,
    });

    h.current!.open(parseWorkspaceFileLink('missing.png')!);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledWith(missing));
    expect(stat).toHaveBeenCalledTimes(2);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it.each([
    { status: 500, body: { errorKind: 'internal_error' } },
    { status: 404, body: { errorKind: 'workspace_not_found' } },
    new Error('timeout'),
  ])('does not fall back after %j', async (error) => {
    const stat = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue({ type: 'file' });
    const onFailure = vi.fn();
    const onOpenFile = vi.fn();
    const h = mountHandler({
      workspaceCwd: WS,
      baseCwd: WT,
      stat,
      onFailure,
      onOpenFile,
    });
    h.current!.open(parseWorkspaceFileLink('report.md')!);
    await Promise.resolve();
    expect(onFailure).toHaveBeenCalledWith(error);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it.each([undefined, WT])(
    'reports a directory without opening it (base %s)',
    async (baseCwd) => {
      const stat = vi.fn().mockResolvedValue({ type: 'directory' });
      const onFailure = vi.fn();
      const onOpenFile = vi.fn();
      const h = mountHandler({
        workspaceCwd: WS,
        baseCwd,
        stat,
        onFailure,
        onOpenFile,
      });
      h.current!.open(parseWorkspaceFileLink('shots')!);
      await Promise.resolve();
      expect(onFailure).toHaveBeenCalledTimes(1);
      expect(stat).toHaveBeenCalledTimes(1);
      expect(onOpenFile).not.toHaveBeenCalled();
    },
  );

  it('waits for a checkout and cancels an in-flight open when it changes', async () => {
    const pending = Promise.withResolvers<{ type: string }>();
    const stat = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ type: 'file' });
    const opts = {
      workspaceCwd: WS,
      stat,
      onOpenFile: vi.fn(),
      onFailure: vi.fn(),
    };
    const h = mountHandler({ ...opts, baseCwd: null });
    const link = parseWorkspaceFileLink('a.png')!;
    expect(h.current!.canOpen(link)).toBe(false);
    expect(h.current!.open(link)).toBe(false);
    expect(stat).not.toHaveBeenCalled();
    h.rerender({ ...opts, baseCwd: WT });
    h.current!.open(link);
    expect(stat).toHaveBeenCalledWith('.qwen/worktrees/wt-1/a.png');
    h.rerender({ ...opts, baseCwd: WT + '-next' });
    pending.resolve({ type: 'file' });
    await Promise.resolve();
    expect(opts.onOpenFile).not.toHaveBeenCalled();
    h.current!.open(link);
    await Promise.resolve();
    expect(opts.onOpenFile).toHaveBeenCalledWith({
      name: 'a.png',
      workspacePath: '.qwen/worktrees/wt-1-next/a.png',
    });
  });

  it('discards a stale error without probing the workspace or showing a toast', async () => {
    const pending = Promise.withResolvers<{ type: string }>();
    const stat = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ type: 'file' });
    const onOpenFile = vi.fn();
    const onFailure = vi.fn();
    const h = mountHandler({
      workspaceCwd: WS,
      baseCwd: WT,
      stat,
      onOpenFile,
      onFailure,
    });
    h.current!.open(parseWorkspaceFileLink('a.png')!);
    h.current!.open(parseWorkspaceFileLink('b.png')!);
    await Promise.resolve();
    pending.reject(missing);
    await Promise.resolve();
    expect(stat).toHaveBeenCalledTimes(2);
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledWith({
      name: 'b.png',
      workspacePath: '.qwen/worktrees/wt-1/b.png',
    });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('ignores stale stat resolution after session switch, newer click, or unmount', async () => {
    let ownerCurrent = true;
    const first = Promise.withResolvers<{ type: string }>();
    const second = Promise.withResolvers<{ type: string }>();
    const stat = vi.fn((p: string) =>
      p.endsWith('first.png') ? first.promise : second.promise,
    );
    const onOpenFile = vi.fn();
    const h = mountHandler({
      workspaceCwd: WS,
      baseCwd: WT,
      stat,
      captureOwner: () => ({ isCurrent: () => ownerCurrent }),
      onOpenFile,
    });

    h.current!.open(parseWorkspaceFileLink('first.png')!);
    h.current!.open(parseWorkspaceFileLink('second.png')!);

    first.resolve({ type: 'file' });
    await Promise.resolve();
    expect(onOpenFile).not.toHaveBeenCalled();

    second.resolve({ type: 'file' });
    await vi.waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        name: 'second.png',
        workspacePath: '.qwen/worktrees/wt-1/second.png',
      }),
    );

    onOpenFile.mockClear();
    const third = Promise.withResolvers<{ type: string }>();
    stat.mockReturnValueOnce(third.promise);
    h.current!.open(parseWorkspaceFileLink('third.png')!);
    ownerCurrent = false;
    third.resolve({ type: 'file' });
    await Promise.resolve();
    expect(onOpenFile).not.toHaveBeenCalled();

    ownerCurrent = true;
    const fourth = Promise.withResolvers<{ type: string }>();
    stat.mockReturnValueOnce(fourth.promise);
    h.current!.open(parseWorkspaceFileLink('fourth.png')!);
    h.unmount();
    fourth.resolve({ type: 'file' });
    await Promise.resolve();
    expect(onOpenFile).not.toHaveBeenCalled();
  });
});
