// @vitest-environment jsdom
import { act, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import styles from '../artifacts/ArtifactPanel.module.css';
import {
  RightPanelShell,
  useRightPanelHandoffFocus,
  type RightPanelShellProps,
} from './RightPanelShell';

describe('RightPanelShell', () => {
  let root: Root;
  let container: HTMLDivElement;
  let onSelectTab: ReturnType<typeof vi.fn>;
  let onCloseTab: ReturnType<typeof vi.fn>;
  let onClose: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onSelectTab = vi.fn();
    onCloseTab = vi.fn();
    onClose = vi.fn();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  async function render(props: Partial<RightPanelShellProps> = {}) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <RightPanelShell
            tabs={[
              { id: 'tab-1', title: 'First tab', icon: <svg /> },
              { id: 'tab-2', title: 'Second tab' },
            ]}
            activeTabId="tab-1"
            onSelectTab={onSelectTab}
            onCloseTab={onCloseTab}
            onClose={onClose}
            {...props}
          >
            <div data-testid="tab-content">content</div>
          </RightPanelShell>
        </I18nProvider>,
      );
      await flush();
    });
  }

  function buttonByName(name: string) {
    return [...document.body.querySelectorAll('button')].find(
      (node) =>
        node.getAttribute('aria-label') === name || node.textContent === name,
    );
  }

  it('renders the tab strip and routes selection and close', async () => {
    await render();
    const tabs = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'First tab',
      'Second tab',
    ]);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false');
    await act(async () => {
      tabs[1]!.click();
      await flush();
    });
    expect(onSelectTab).toHaveBeenCalledWith('tab-2');
    const close = buttonByName('Close First tab');
    expect(close).toBeTruthy();
    await act(async () => {
      close!.click();
      await flush();
    });
    expect(onCloseTab).toHaveBeenCalledWith('tab-1');
    expect(
      document.body.querySelector('[data-testid="tab-content"]'),
    ).toBeTruthy();
  });

  it('omits the icon slot for icon-less tabs', async () => {
    await render({
      tabs: [{ id: 'tab-1', title: 'No icon' }],
      activeTabId: 'tab-1',
    });
    const tab = document.body.querySelector('[role="tab"]')!;
    expect(tab.querySelectorAll('span').length).toBe(2);
  });

  it('shows the add menu only with an active tab and entries', async () => {
    const onSelect = vi.fn();
    await render({
      menuEntries: [
        { key: 'a', label: 'Open A', onSelect },
        { key: 'sep', separator: true },
        { key: 'b', label: 'Open B', disabled: true },
      ],
    });
    const add = buttonByName('Add panel');
    expect(add).toBeTruthy();
    await act(async () => {
      add!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await flush();
    });
    const items = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    expect(items.map((item) => item.textContent)).toEqual(['Open A', 'Open B']);
    expect(items[1]?.getAttribute('data-disabled')).toBe('');
    await act(async () => {
      items[0]!.click();
      await flush();
    });
    expect(onSelect).toHaveBeenCalled();

    await render({ menuEntries: [] });
    expect(buttonByName('Add panel')).toBeUndefined();
    await render({
      tabs: [],
      activeTabId: null,
      menuEntries: [{ key: 'a', label: 'Open A' }],
    });
    expect(buttonByName('Add panel')).toBeUndefined();
  });

  it('renders empty actions with disabled/busy states and custom nodes', async () => {
    const onSelect = vi.fn();
    await render({
      tabs: [],
      activeTabId: null,
      emptyActions: [
        {
          key: 'a',
          title: 'Open A',
          hint: 'hint a',
          testId: 'empty-a',
          onSelect,
        },
        {
          key: 'b',
          title: 'Open B',
          disabled: true,
          busy: true,
          chevronStrokeWidth: 2,
        },
        {
          key: 'idle',
          title: 'Open Idle',
          busy: false,
          testId: 'empty-idle',
        },
        { key: 'c', node: <button data-testid="custom-node">Custom</button> },
      ],
    });
    expect(
      document.body.querySelector('[data-testid="right-panel-empty-actions"]'),
    ).toBeTruthy();
    const a = document.body.querySelector('[data-testid="empty-a"]')!;
    expect(a.textContent).toContain('hint a');
    expect(a.getAttribute('aria-busy')).toBeNull();
    expect(a.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.6');
    await act(async () => {
      (a as HTMLButtonElement).click();
      await flush();
    });
    expect(onSelect).toHaveBeenCalled();
    const b = [...document.body.querySelectorAll('button')].find((node) =>
      node.textContent?.startsWith('Open B'),
    )!;
    expect(b.disabled).toBe(true);
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.querySelector('svg')?.getAttribute('stroke-width')).toBe('2');
    const idle = document.body.querySelector('[data-testid="empty-idle"]')!;
    expect(idle.getAttribute('aria-busy')).toBe('false');
    expect(
      document.body.querySelector('[data-testid="custom-node"]'),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-testid="tab-content"]'),
    ).toBeNull();
  });

  it('shows the restoring skeleton instead of empty actions', async () => {
    await render({ tabs: [], activeTabId: null, restoring: true });
    expect(
      document.body.querySelector(
        '[data-testid="right-panel-loading-skeleton"]',
      ),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-testid="right-panel-empty-actions"]'),
    ).toBeNull();
  });

  it('routes fullscreen and close, and gates the banner by variant', async () => {
    const onToggleFullscreen = vi.fn();
    await render({
      onToggleFullscreen,
      banner: <div data-testid="banner">banner</div>,
      explain: <div data-testid="explain">explain</div>,
    });
    expect(document.body.querySelector('[data-testid="banner"]')).toBeNull();
    expect(
      document.body.querySelector('[data-testid="artifact-panel-explanation"]'),
    ).toBeTruthy();
    const fullscreen = buttonByName('Fullscreen');
    expect(fullscreen?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      fullscreen!.click();
      await flush();
    });
    expect(onToggleFullscreen).toHaveBeenCalled();
    const close = buttonByName('Toggle right panel');
    await act(async () => {
      close!.click();
      await flush();
    });
    expect(onClose).toHaveBeenCalled();

    await render({
      variant: 'drawer',
      banner: <div data-testid="banner">banner</div>,
    });
    expect(document.body.querySelector('[data-testid="banner"]')).toBeTruthy();
    expect(document.body.querySelector('aside')?.className).toContain(
      'panelDrawer',
    );
  });

  it('applies the docked width only when not fullscreen', async () => {
    await render({ panelWidth: 480 });
    const aside = document.body.querySelector('aside')!;
    expect(aside.style.width).toBe('480px');
    expect(aside.style.flexBasis).toBe('480px');
    await render({ panelWidth: 480, fullscreen: true });
    expect(document.body.querySelector('aside')!.style.width).toBe('');
  });

  it('applies bodyClassName, iconClassName, and active-tab wrapper styling', async () => {
    await render({
      tabs: [
        {
          id: 'tab-1',
          title: 'First tab',
          icon: <svg />,
          iconClassName: 'custom-icon-cls',
        },
        { id: 'tab-2', title: 'Second tab' },
      ],
      activeTabId: 'tab-2',
      bodyClassName: 'custom-body-cls',
    });
    const tabs = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs[0]?.parentElement?.classList.contains(styles.tabActive)).toBe(
      false,
    );
    expect(tabs[1]?.parentElement?.classList.contains(styles.tabActive)).toBe(
      true,
    );
    const iconSpan = tabs[0]?.querySelector('span');
    expect(iconSpan?.className).toContain('custom-icon-cls');
    const body = document.body.querySelector(
      '[data-testid="tab-content"]',
    )?.parentElement;
    expect(body?.className).toContain('custom-body-cls');
    expect(buttonByName('Fullscreen')).toBeUndefined();
    expect(buttonByName('Exit fullscreen')).toBeUndefined();
    expect(document.body.querySelector('[role="tabpanel"]')).toBeNull();
  });

  it('omits the tablist when tabs are empty', async () => {
    await render({ tabs: [], activeTabId: null });
    expect(document.body.querySelector('[role="tablist"]')).toBeNull();
  });

  it('supports WAI-ARIA tabpanel semantics and arrow-key navigation when opted in', async () => {
    await render({
      activeTabId: 'tab-1',
      tabpanelAccessibility: true,
    });
    const tabs = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs[0]?.tabIndex).toBe(0);
    expect(tabs[1]?.tabIndex).toBe(-1);
    const panel = document.body.querySelector('[role="tabpanel"]');
    expect(panel).toBeTruthy();
    expect(panel?.id).toBeTruthy();
    expect(tabs[0]?.getAttribute('aria-controls')).toBe(panel?.id);
    expect(panel?.getAttribute('aria-labelledby')).toBe(tabs[0]?.id);

    await act(async () => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
      await flush();
    });
    expect(onSelectTab).toHaveBeenCalledWith('tab-2');
    await act(async () => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
      await flush();
    });
    expect(onSelectTab).toHaveBeenCalledWith('tab-2');
    await act(async () => {
      tabs[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      );
      await flush();
    });
    expect(onSelectTab).toHaveBeenCalledWith('tab-1');
  });

  it('hands off focus when a focused closed-shadow host crosses the floating breakpoint', async () => {
    const host = document.createElement('div');
    host.tabIndex = 0;
    const shadow = host.attachShadow({ mode: 'closed' });
    const mount = document.createElement('div');
    shadow.appendChild(mount);
    container.appendChild(host);
    const shadowRoot = createRoot(mount);
    function Harness({ floating }: { floating: boolean }) {
      const ref = useRightPanelHandoffFocus(floating, true);
      return (
        <button ref={ref} aria-label="Handoff target">
          Target
        </button>
      );
    }
    await act(async () => {
      shadowRoot.render(<Harness floating />);
      await flush();
    });
    host.focus();
    expect(document.activeElement).toBe(host);
    await act(async () => {
      shadowRoot.render(<Harness floating={false} />);
      await flush();
    });
    expect(shadow.activeElement).toBe(
      shadow.querySelector('button[aria-label="Handoff target"]'),
    );
    await act(async () => shadowRoot.unmount());
    host.remove();
  });

  it('leaves focus with another element when the floating breakpoint flips', async () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    function Harness({ floating }: { floating: boolean }) {
      const ref = useRightPanelHandoffFocus(floating, true);
      return (
        <button ref={ref} aria-label="Handoff target">
          Target
        </button>
      );
    }
    await act(async () => {
      root.render(<Harness floating={false} />);
      await flush();
    });
    input.focus();
    expect(document.activeElement).toBe(input);
    await act(async () => {
      root.render(<Harness floating />);
      await flush();
    });
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it('does not steal focus claimed by a child mounted in a later commit', async () => {
    function DelayedChild({
      targetRef,
    }: {
      targetRef: RefObject<HTMLButtonElement | null>;
    }) {
      const [mounted, setMounted] = useState(false);
      const inputRef = useRef<HTMLInputElement>(null);
      useLayoutEffect(() => setMounted(true), []);
      useLayoutEffect(() => {
        if (mounted) inputRef.current?.focus();
      }, [mounted]);
      return (
        <>
          {mounted && <input ref={inputRef} aria-label="Child input" />}
          {mounted && (
            <button ref={targetRef} aria-label="Handoff target">
              Target
            </button>
          )}
        </>
      );
    }
    function Harness({ floating }: { floating: boolean }) {
      const ref = useRightPanelHandoffFocus(floating, true);
      return floating ? <DelayedChild targetRef={ref} /> : <span />;
    }
    await act(async () => {
      root.render(<Harness floating={false} />);
      await flush();
    });
    await act(async () => {
      root.render(<Harness floating />);
      await flush();
    });
    expect(document.activeElement).toBe(
      container.querySelector('input[aria-label="Child input"]'),
    );
  });
});
