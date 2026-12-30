/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionArtifact } from '@qwen-code/sdk';
import { I18nProvider } from '../../i18n';
import {
  ArtifactPanel,
  type ArtifactPanelTab,
  type ArtifactWorkspaceActions,
} from './ArtifactPanel';
import { HtmlArtifactPreviewWorkbench } from './HtmlArtifactPreviewWorkbench';
import * as workbenchMessages from './html-preview-workbench-messages';
import * as workbenchMessagesStub from './html-preview-workbench-messages.transcript-stub';

vi.mock(
  '@qwen-code/web-shell/daemon-react-sdk',
  async (importOriginal: () => Promise<Record<string, unknown>>) => ({
    ...(await importOriginal()),
    useActions: () => ({
      cancelTask: vi.fn(),
      getTasks: vi.fn(),
      getTaskRuntime: vi.fn(),
    }),
    useWorkspace: () => ({
      capabilities: {
        features: [] as string[],
        workspaceCwd: '/workspace',
        workspaces: [
          {
            id: 'ws-1',
            cwd: '/workspace',
            primary: true,
            trusted: true,
          },
        ],
      },
      client: {
        workspaceByCwd: vi.fn(),
        readSessionArtifactContent: vi.fn(),
      },
    }),
    useConnection: () => ({
      sessionId: 'active-session',
      clientId: 'active-viewer',
    }),
    useWorkspaceActions: () => ({}),
  }),
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderWorkbench(
  language: 'en' | 'zh-CN' = 'en',
  options: {
    showRefreshControl?: boolean;
    showSourceControl?: boolean;
  } = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() =>
    root.render(
      <I18nProvider language={language}>
        <HtmlArtifactPreviewWorkbench
          content="<h1>Hello preview</h1>"
          workspacePath="index.html"
          showRefreshControl={options.showRefreshControl}
          showSourceControl={options.showSourceControl}
          renderPreview={(revision) => (
            <iframe
              key={revision}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcDoc="<html><body><h1>Hello preview</h1></body></html>"
              title="Preview index.html"
            />
          )}
          renderSource={(content): ReactNode => (
            <div data-testid="source-view">{content}</div>
          )}
        />
      </I18nProvider>,
    ),
  );
  return container;
}

function makeWorkspaceActions(content: string): ArtifactWorkspaceActions {
  return {
    listDirectory: vi.fn(async () => ({
      path: '',
      entries: [],
      truncated: false,
    })),
    stat: vi.fn(async () => ({
      type: 'file' as const,
      sizeBytes: content.length,
      modifiedMs: 1,
    })),
    readWorkspaceFile: vi.fn(async () => ({
      content,
      encoding: 'utf-8',
      truncated: false,
    })),
    readFileBytes: vi.fn(async () => ({
      data: '',
      bytesRead: 0,
      sizeBytes: content.length,
      eof: true,
    })),
  };
}

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
});

describe('HtmlArtifactPreviewWorkbench', () => {
  it('renders a safe preview and changes device viewport state', async () => {
    const container = renderWorkbench();
    await flush();

    const frame = container.querySelector<HTMLIFrameElement>('iframe');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame?.hasAttribute('allow')).toBe(false);
    expect(frame?.getAttribute('srcdoc')).toContain('Hello preview');
    expect(
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="html-preview-viewport-desktop"]',
        )
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="html-preview-viewport-tablet"]',
        )
        ?.click(),
    );
    expect(container.textContent).toContain('Tablet');
    expect(container.textContent).toContain('768 × 1024px');
    const frameBox = container.querySelector<HTMLElement>(
      '[data-testid="html-preview-frame"]',
    );
    expect(frameBox?.style.width).toBe('768px');
    expect(frameBox?.style.height).toBe('1024px');
    expect(
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="html-preview-viewport-tablet"]',
        )
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('keeps custom input drafts editable until commit', async () => {
    const container = renderWorkbench();
    await flush();

    expect(
      container.querySelector('input[aria-label="Width (px)"]'),
    ).toBeNull();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="html-preview-viewport-custom"]',
        )
        ?.click(),
    );
    const width = container.querySelector<HTMLInputElement>(
      'input[aria-label="Width (px)"]',
    )!;
    const height = container.querySelector<HTMLInputElement>(
      'input[aria-label="Height (px)"]',
    )!;
    expect(width.value).toBe('1024');
    expect(height.value).toBe('768');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(width, '1234');
      width.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(width.value).toBe('1234');
    expect(container.textContent).toContain('1024 × 768px');
    act(() => {
      width.focus();
      width.blur();
    });
    expect(container.textContent).toContain('1234 × 768px');

    // Empty/whitespace draft preserves prior width; out-of-range/fractional rounds and clamps cleanly.
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(width, '   ');
      width.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      width.focus();
      width.blur();
    });
    expect(width.value).toBe('1234');
    expect(container.textContent).toContain('1234 × 768px');

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(width, '1440.4');
      width.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      width.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(width.value).toBe('1440');
    const frameBox = container.querySelector<HTMLElement>(
      '[data-testid="html-preview-frame"]',
    );
    expect(frameBox?.style.width).toBe('1440px');
    expect(frameBox?.style.maxWidth).toBe('none');

    const scale = container.querySelector<HTMLInputElement>(
      'input[aria-label="Scale"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(scale, '75');
      scale.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('output')?.textContent).toBe('75%');
    expect(frameBox?.style.width).toBe('1080px');

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(width, '10');
      width.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      width.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(width.value).toBe('320');
    expect(frameBox?.style.width).toBe('240px');
    expect(container.textContent).toContain('320 × 768px');

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(width, 'abc');
      width.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      width.focus();
      width.blur();
    });
    expect(width.value).toBe('320');
  });

  it('hides outer-owned source and refresh controls', async () => {
    const container = renderWorkbench('en', {
      showRefreshControl: false,
      showSourceControl: false,
    });
    await flush();
    expect(
      container.querySelector('[data-testid="html-preview-refresh"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="html-preview-source-toggle"]'),
    ).toBeNull();
    expect(container.querySelector('iframe')).not.toBeNull();
  });

  it('unmounts the iframe in source mode and requests a refresh', async () => {
    const container = renderWorkbench('zh-CN');
    await flush();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="html-preview-source-toggle"]',
    )!;
    const firstFrame = container.querySelector('iframe');
    act(() => toggle.click());
    expect(container.querySelector('iframe')).toBeNull();
    expect(
      container.querySelector('[data-testid="source-view"]')?.textContent,
    ).toContain('<h1>Hello preview</h1>');

    act(() => toggle.click());
    await flush();
    const refresh = container.querySelector<HTMLButtonElement>(
      '[data-testid="html-preview-refresh"]',
    )!;
    act(() => refresh.click());
    expect(container.querySelector('iframe')).not.toBeNull();
    expect(container.querySelector('iframe')).not.toBe(firstFrame);
    expect(container.textContent).toContain('桌面');
    expect(firstFrame?.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('hides the workbench source toggle when outer attachment preview or large-document toggle owns source', async () => {
    const html = '<!doctype html><html><body><p>Attachment</p></body></html>';

    const attachmentTab: ArtifactPanelTab = {
      id: 'file:attachment-html',
      kind: 'file',
      title: 'report.html',
      workspacePath: 'report.html',
      previewContent: html,
      previewMimeType: 'text/html',
      previewOnly: true,
      workspaceCwd: '/workspace',
      workspaceId: 'ws-1',
    };
    const attachmentContainer = document.createElement('div');
    document.body.appendChild(attachmentContainer);
    const attachmentRoot = createRoot(attachmentContainer);
    mounted.push({ root: attachmentRoot, container: attachmentContainer });
    act(() =>
      attachmentRoot.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[attachmentTab]}
            activeTabId={attachmentTab.id}
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
            workspaceActions={makeWorkspaceActions(html)}
          />
        </I18nProvider>,
      ),
    );
    await flush();
    const outerAttachmentToggle =
      attachmentContainer.querySelector<HTMLButtonElement>(
        'button[aria-label="Preview"]',
      );
    expect(outerAttachmentToggle).not.toBeNull();
    act(() => {
      outerAttachmentToggle?.click();
    });
    await flush();
    expect(
      attachmentContainer.querySelector(
        '[data-testid="html-preview-workbench"]',
      ),
    ).not.toBeNull();
    expect(
      attachmentContainer.querySelector(
        '[data-testid="html-preview-source-toggle"]',
      ),
    ).toBeNull();

    const largeHtml = `<!doctype html><html><body>${'x'.repeat(1024 * 1024 + 32)}</body></html>`;
    const largeArtifact: DaemonSessionArtifact = {
      id: 'artifact-html-large',
      title: 'landing.html',
      kind: 'html',
      storage: 'workspace',
      status: 'available',
      source: 'tool',
      workspacePath: 'landing.html',
      mimeType: 'text/html',
      sizeBytes: largeHtml.length,
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
    };
    const largeTab: ArtifactPanelTab = {
      id: 'artifact:artifact-html-large',
      kind: 'artifact',
      title: 'landing.html',
      artifactId: largeArtifact.id,
      previewContent: largeHtml,
      workspaceCwd: '/workspace',
      workspaceId: 'ws-1',
    };
    const largeContainer = document.createElement('div');
    document.body.appendChild(largeContainer);
    const largeRoot = createRoot(largeContainer);
    mounted.push({ root: largeRoot, container: largeContainer });
    act(() =>
      largeRoot.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[largeArtifact]}
            tabs={[largeTab]}
            activeTabId={largeTab.id}
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
            workspaceActions={makeWorkspaceActions(largeHtml)}
          />
        </I18nProvider>,
      ),
    );
    await flush();
    const renderFullButton = Array.from(
      largeContainer.querySelectorAll('button'),
    ).find((button) => button.textContent?.includes('Render full preview'));
    expect(renderFullButton).toBeDefined();
    act(() => {
      renderFullButton?.click();
    });
    await flush();
    expect(
      largeContainer.querySelector('[data-testid="html-preview-workbench"]'),
    ).not.toBeNull();
    expect(
      largeContainer.querySelector(
        '[data-testid="html-preview-source-toggle"]',
      ),
    ).toBeNull();
    expect(
      largeContainer.querySelector('[data-testid="html-preview-refresh"]'),
    ).not.toBeNull();
  });

  it('keeps workbench source and refresh controls for artifact detail when no outer toggle owns them', async () => {
    const html = '<!doctype html><html><body><p>Artifact</p></body></html>';
    const artifact: DaemonSessionArtifact = {
      id: 'artifact-html-small',
      title: 'small.html',
      kind: 'html',
      storage: 'workspace',
      status: 'available',
      source: 'tool',
      workspacePath: 'small.html',
      mimeType: 'text/html',
      sizeBytes: html.length,
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
    };
    const tab: ArtifactPanelTab = {
      id: 'artifact:artifact-html-small',
      kind: 'artifact',
      title: 'small.html',
      artifactId: artifact.id,
      previewContent: html,
      workspaceCwd: '/workspace',
      workspaceId: 'ws-1',
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[artifact]}
            tabs={[tab]}
            activeTabId={tab.id}
            reviewChanges={[]}
            selectedReviewPath={null}
            onSelectTab={() => {}}
            onCloseTab={() => {}}
            onOpenFilePreview={() => {}}
            onClose={() => {}}
            workspaceActions={makeWorkspaceActions(html)}
          />
        </I18nProvider>,
      ),
    );
    await flush();
    expect(
      container.querySelector('[data-testid="html-preview-workbench"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="html-preview-source-toggle"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="html-preview-refresh"]'),
    ).not.toBeNull();
  });

  it('stubs interactive HTML workbench messages in transcript builds', () => {
    expect(Object.keys(workbenchMessagesStub).sort()).toEqual(
      Object.keys(workbenchMessages).sort(),
    );
    const expectedKeys = Object.keys(
      workbenchMessages.HTML_PREVIEW_WORKBENCH_MESSAGES_EN,
    ).sort();
    expect(expectedKeys).toHaveLength(10);
    for (const localeMessages of Object.values(workbenchMessages)) {
      expect(Object.keys(localeMessages).sort()).toEqual(expectedKeys);
    }
    for (const exportMap of Object.values(workbenchMessagesStub)) {
      expect(exportMap).toEqual({});
    }
    const viteConfig = readFileSync(
      resolve(import.meta.dirname, '../../../vite.lib.config.ts'),
      'utf8',
    );
    const start = viteConfig.indexOf(
      'export const TRANSCRIPT_STUBS = new Map(',
    );
    expect(start).toBeGreaterThanOrEqual(0);
    const end = viteConfig.indexOf(');', start);
    const stubMap = viteConfig.slice(start, end);
    expect(stubMap).toContain(
      "'./client/components/artifacts/html-preview-workbench-messages.ts'",
    );
    expect(stubMap).toContain(
      "'./client/components/artifacts/html-preview-workbench-messages.transcript-stub.ts'",
    );
  });
});
