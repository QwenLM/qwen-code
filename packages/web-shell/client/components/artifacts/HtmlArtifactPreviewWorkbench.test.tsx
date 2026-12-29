// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { HtmlArtifactPreviewWorkbench } from './HtmlArtifactPreviewWorkbench';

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
});
