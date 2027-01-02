// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const externalOpenMock = vi.hoisted(() => ({
  isDesktopShell: vi.fn(() => false),
  isExternalOpenUrl: vi.fn(() => true),
  openExternalUrl: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../utils/externalOpen', () => externalOpenMock);

import { I18nProvider } from '../../i18n';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import { Markdown } from './Markdown';
import {
  useWorkspaceFileLinkHandler,
  WorkspaceFileLinkOpenerContext,
  type UseWorkspaceFileLinkHandlerOptions,
} from './workspace-file-link';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  externalOpenMock.isDesktopShell.mockReturnValue(false);
  vi.clearAllMocks();
});

function ProviderHarness({
  handlerOptions,
  children,
}: {
  handlerOptions?: UseWorkspaceFileLinkHandlerOptions;
  children: ReactNode;
}) {
  const handler = useWorkspaceFileLinkHandler(
    handlerOptions ?? {
      workspaceCwd: undefined,
      onOpenFile: undefined,
      onFailure: vi.fn(),
    },
  );
  return (
    <WorkspaceFileLinkOpenerContext.Provider value={handler}>
      {children}
    </WorkspaceFileLinkOpenerContext.Provider>
  );
}

function renderMarkdown(
  content: string,
  opts?: {
    handlerOptions?: UseWorkspaceFileLinkHandlerOptions;
    renderMode?: TranscriptRenderMode;
  },
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="zh-CN">
        <TranscriptRenderModeProvider value={opts?.renderMode ?? 'interactive'}>
          <ProviderHarness handlerOptions={opts?.handlerOptions}>
            <Markdown content={content} />
          </ProviderHarness>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

describe('Markdown workspace file links', () => {
  const WS = '/workspace/demo';
  const WT = '/workspace/demo/.qwen/worktrees/eager-leaf-620e74';

  const SCREENSHOT_REPORT = [
    '### 实际效果截图',
    '',
    '| 场景 | 桌面端 | 手机端 |',
    '|---|---|---|',
    '| 正常浏览 | [查看截图](.qwen/e2e-tests/s1-preview-35849/desktop-history.png) | [查看截图](.qwen/e2e-tests/s1-preview-35849/mobile-history.png) |',
    '| 失败重试 | [查看截图](.qwen/e2e-tests/s1-preview-35849/desktop-failure.png) | [查看截图](.qwen/e2e-tests/s1-preview-35849/mobile-failure.png) |',
    '',
    '[手机侧栏截图](.qwen/e2e-tests/s1-preview-35849/mobile-sidebar.png)',
  ].join('\n');

  it('opens table and standalone relative screenshot links in a worktree session', async () => {
    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const onOpenFile = vi.fn();
    const stat = vi.fn(async () => ({ type: 'file' }));
    const container = renderMarkdown(SCREENSHOT_REPORT, {
      handlerOptions: {
        workspaceCwd: WS,
        baseCwd: WT,
        stat,
        onOpenFile,
        onFailure: vi.fn(),
      },
    });

    const links = Array.from(container.querySelectorAll('a'));
    const tableLink = links.find(
      (a) =>
        a.textContent === '查看截图' &&
        a.getAttribute('title') ===
          '.qwen/e2e-tests/s1-preview-35849/desktop-history.png',
    );
    expect(tableLink).toBeTruthy();
    expect(tableLink?.getAttribute('href')).toBe('#');
    expect(tableLink?.getAttribute('role')).toBe('button');

    const clickEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      tableLink!.dispatchEvent(clickEvent);
    });
    expect(clickEvent.defaultPrevented).toBe(true);
    await vi.waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        name: 'desktop-history.png',
        workspacePath:
          '.qwen/worktrees/eager-leaf-620e74/.qwen/e2e-tests/s1-preview-35849/desktop-history.png',
      }),
    );
    expect(externalOpenMock.openExternalUrl).not.toHaveBeenCalled();

    onOpenFile.mockClear();
    const standaloneLink = links.find((a) => a.textContent === '手机侧栏截图');
    expect(standaloneLink).toBeTruthy();
    act(() => {
      standaloneLink!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: ' ',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await vi.waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        name: 'mobile-sidebar.png',
        workspacePath:
          '.qwen/worktrees/eager-leaf-620e74/.qwen/e2e-tests/s1-preview-35849/mobile-sidebar.png',
      }),
    );
  });

  it('intercepts in-workspace absolute paths while leaving non-workspace root paths and external links alone', async () => {
    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const onOpenFile = vi.fn();
    const container = renderMarkdown(
      [
        `[Inside](${WS}/docs/arch.md)`,
        '[AppRoute](/docs/api)',
        '[External](https://example.com/page)',
        '[Escape](../../../../etc/passwd)',
        '[XSS](javascript:alert(1))',
      ].join(' '),
      {
        handlerOptions: {
          workspaceCwd: WS,
          onOpenFile,
          stat: async () => ({ type: 'file' }),
          onFailure: vi.fn(),
        },
      },
    );

    const byText = (label: string) =>
      Array.from(container.querySelectorAll('a')).find(
        (a) => a.textContent === label,
      )!;

    const inside = byText('Inside');
    expect(inside.getAttribute('href')).toBe('#');
    expect(inside.getAttribute('role')).toBe('button');
    act(() => {
      inside.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    await Promise.resolve();
    expect(externalOpenMock.openExternalUrl).not.toHaveBeenCalled();
    expect(onOpenFile).toHaveBeenCalledWith({
      name: 'arch.md',
      workspacePath: 'docs/arch.md',
    });

    const appRoute = byText('AppRoute');
    expect(appRoute.getAttribute('href')).toBe('/docs/api');
    expect(appRoute.getAttribute('role')).toBeNull();
    act(() => appRoute.click());
    expect(externalOpenMock.openExternalUrl).toHaveBeenCalledWith('/docs/api');

    const external = byText('External');
    expect(external.getAttribute('href')).toBe('https://example.com/page');
    expect(external.getAttribute('role')).toBeNull();

    const escape = byText('Escape');
    expect(escape.getAttribute('href')).toBeNull();
    expect(escape.getAttribute('role')).toBeNull();

    const xss = byText('XSS');
    expect(xss.getAttribute('href')).toBeNull();
    expect(xss.getAttribute('role')).toBeNull();
  });

  it('does not activate workspace file links in non-interactive render modes', () => {
    const onOpenFile = vi.fn();
    for (const renderMode of ['document', 'readonly'] as const) {
      const container = renderMarkdown(
        '[查看截图](.qwen/e2e-tests/s1-preview-35849/desktop-history.png)',
        {
          handlerOptions: {
            workspaceCwd: WS,
            onOpenFile,
            stat: async () => ({ type: 'file' }),
            onFailure: vi.fn(),
          },
          renderMode,
        },
      );
      const link = container.querySelector('a')!;
      expect(link.getAttribute('href')).toBeNull();
      expect(link.getAttribute('role')).toBeNull();
      act(() => {
        link.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onOpenFile).not.toHaveBeenCalled();
    }
  });
});
