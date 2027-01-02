// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import * as transcriptStub from './workspace-file-link.transcript-stub';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.clearAllMocks();
});

function mountHandler(options: UseWorkspaceFileLinkHandlerOptions) {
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
  act(() => {
    root.render(createElement(Harness, { opts: options }));
  });
  const entry = { root, container };
  mounted.push(entry);
  return {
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

  it('returns null when workspaceCwd or onOpenFile is missing', () => {
    const noWs = mountHandler({
      workspaceCwd: undefined,
      onOpenFile: vi.fn(),
    });
    expect(noWs.current).toBeNull();

    const noOpen = mountHandler({
      workspaceCwd: WS,
      onOpenFile: undefined,
    });
    expect(noOpen.current).toBeNull();
  });

  it('opens a single candidate immediately without calling stat', () => {
    const stat = vi.fn();
    const onOpenFile = vi.fn();
    const h = mountHandler({ workspaceCwd: WS, stat, onOpenFile });

    const link = parseWorkspaceFileLink('docs/shot.png')!;
    expect(h.current?.canOpen(link)).toBe(true);
    expect(h.current?.open(link)).toBe(true);
    expect(stat).not.toHaveBeenCalled();
    expect(onOpenFile).toHaveBeenCalledWith({
      name: 'shot.png',
      workspacePath: 'docs/shot.png',
    });
  });

  it('prefers the worktree candidate and falls back to workspace root when missing', async () => {
    const stat = vi.fn(async (p: string) => {
      if (p === '.qwen/worktrees/wt-1/in-wt.png') return { type: 'file' };
      if (p === 'only-in-root.png') return { type: 'file' };
      throw new Error('ENOENT');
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

  it('falls back to primary candidate when neither exists so caller reports preview error', async () => {
    const stat = vi.fn(async () => {
      throw new Error('ENOENT');
    });
    const onOpenFile = vi.fn();
    const h = mountHandler({ workspaceCwd: WS, baseCwd: WT, stat, onOpenFile });

    h.current!.open(parseWorkspaceFileLink('missing.png')!);
    await vi.waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        name: 'missing.png',
        workspacePath: '.qwen/worktrees/wt-1/missing.png',
      }),
    );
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

describe('workspace-file-link transcript stub wiring', () => {
  it('provides no-op transcript stub exports and registers them in vite.lib.config.ts', () => {
    expect(transcriptStub.WorkspaceFileLinkOpenerContext).toBeNull();
    expect(transcriptStub.renderWorkspaceFileLink()).toBeNull();
    expect(transcriptStub.useWorkspaceFileLinkOpener()).toBeNull();

    const here = dirname(fileURLToPath(import.meta.url));
    const cfg = readFileSync(
      resolve(here, '../../../vite.lib.config.ts'),
      'utf8',
    );
    expect(cfg).toContain(
      './client/components/messages/workspace-file-link.ts',
    );
    expect(cfg).toContain(
      './client/components/messages/workspace-file-link.transcript-stub.ts',
    );
  });
});
