// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ErrorBoundary } from './ErrorBoundary';
import { RootErrorFallback } from './RootErrorFallback';
import type { WebShellLanguage } from '../i18n';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function mount(node: React.ReactNode): { container: HTMLElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  const entry = { container, root };
  mounted.push(entry);
  return entry;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Mirror the embeddable wiring in index.tsx: the boundary wraps the whole App
// and renders RootErrorFallback with an in-place retry. (The standalone entry
// main.tsx instead reloads when the daemon token survives a reload; that path
// is covered in main.test.tsx.)
function RootBoundary({
  children,
  language,
}: {
  children: React.ReactNode;
  language?: WebShellLanguage;
}) {
  return (
    <ErrorBoundary
      label="web-shell-root"
      fallback={(error, reset) => (
        <RootErrorFallback error={error} onRetry={reset} language={language} />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

describe('RootErrorFallback', () => {
  it('renders English copy by default', () => {
    const { container } = mount(
      <RootErrorFallback error={new Error('boom detail')} onRetry={() => {}} />,
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Something went wrong');
    expect(alert?.textContent).toContain('Try again');
  });

  it('keeps the generic body when the failure is not a managed mount gap', () => {
    // The managed hint names two props that the other call sites — standalone
    // app, transcript view, artifact panel — do not accept.
    const { container } = mount(
      <RootErrorFallback error={new Error('x')} onRetry={() => {}} />,
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('An unexpected error occurred');
    expect(alert?.textContent).not.toContain('managedAgentProvider');
  });

  it('shows the raw error message only in dev, never in production', () => {
    vi.stubEnv('DEV', true);
    const dev = mount(
      <RootErrorFallback error={new Error('boom detail')} onRetry={() => {}} />,
    );
    expect(dev.container.textContent).toContain('boom detail');

    vi.stubEnv('DEV', false);
    const prod = mount(
      <RootErrorFallback error={new Error('boom detail')} onRetry={() => {}} />,
    );
    expect(prod.container.textContent).not.toContain('boom detail');
    // The user-facing copy still renders in production.
    expect(prod.container.textContent).toContain('Something went wrong');
    expect(prod.container.textContent).toContain('Try again');
  });

  it('renders zh-CN copy when language is zh-CN', () => {
    const { container } = mount(
      <RootErrorFallback
        error={new Error('x')}
        onRetry={() => {}}
        language="zh-CN"
        retryMode="reload"
      />,
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '出了点问题',
    );
    expect(container.querySelector('button')?.textContent).toBe('重新加载');
  });

  it('renders Arabic RTL copy when language is ar', () => {
    const { container } = mount(
      <RootErrorFallback
        error={new Error('x')}
        onRetry={() => {}}
        language="ar"
        retryMode="reload"
      />,
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.getAttribute('lang')).toBe('ar');
    expect(alert?.getAttribute('dir')).toBe('rtl');
    expect(alert?.textContent).toContain('حدث خطأ ما');
    expect(container.querySelector('button')?.textContent).toBe(
      'إعادة تحميل الصفحة',
    );

    const reset = mount(
      <RootErrorFallback
        error={new Error('x')}
        onRetry={() => {}}
        language="ar"
      />,
    );
    expect(reset.container.querySelector('button')?.textContent).toBe(
      'إعادة المحاولة',
    );
  });

  it('renders zh-TW copy when language is zh-TW', () => {
    const { container } = mount(
      <RootErrorFallback
        error={new Error('x')}
        onRetry={() => {}}
        language="zh-TW"
        retryMode="reload"
      />,
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '出了點問題',
    );
    expect(container.querySelector('button')?.textContent).toBe('重新載入');
  });

  it('catches an App-level render crash instead of white-screening', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    function BrokenApp(): React.ReactElement {
      throw new Error('app render exploded');
    }
    const { container } = mount(
      <RootBoundary>
        <BrokenApp />
      </RootBoundary>,
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('Something went wrong');
    expect(alert?.textContent).toContain('app render exploded');
  });

  it('labels the retry button as a reload when retryMode is reload', () => {
    const { container } = mount(
      <RootErrorFallback
        error={new Error('boom')}
        onRetry={() => {}}
        retryMode="reload"
      />,
    );
    expect(container.querySelector('button')?.textContent).toBe('Reload page');
  });

  it('renders the zh-CN retry label in the default reset mode', () => {
    // No retryMode: the embeddable call sites (index.tsx, WebShellTranscript)
    // rely on the 'reset' default this cell pins.
    const { container } = mount(
      <RootErrorFallback
        error={new Error('boom')}
        onRetry={() => {}}
        language="zh-CN"
      />,
    );
    expect(container.querySelector('button')?.textContent).toBe('重试');
  });

  it('recovers when the user clicks "Try again" after the cause is gone', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // External switch the child reads at render time. The boundary's reset()
    // re-renders the children; flipping this before the click lets the now-
    // healthy App mount.
    let shouldThrow = true;
    function FlakyApp(): React.ReactElement {
      if (shouldThrow) throw new Error('transient');
      return <div data-testid="app">recovered</div>;
    }

    const { container } = mount(
      <RootBoundary>
        <FlakyApp />
      </RootBoundary>,
    );
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="app"]')).toBeNull();

    shouldThrow = false;
    const retryButton = container.querySelector('button');
    expect(retryButton).not.toBeNull();
    act(() => {
      retryButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.querySelector('[data-testid="app"]')?.textContent).toBe(
      'recovered',
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
