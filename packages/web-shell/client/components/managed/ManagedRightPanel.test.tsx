// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedRightPanel } from './ManagedRightPanel';
import { artifact, result } from './managed-tool-result.test-fixtures';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedToolResultReader } from './managed-tool-result-types';

function stubMatchMedia(docked: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: docked && query.includes('1001'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

describe('ManagedRightPanel', () => {
  let root: Root;
  let container: HTMLDivElement;
  let reader: ManagedToolResultReader;
  let provider: ManagedAgentProvider;
  let onClose: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onClose = vi.fn();
    reader = {
      canDownload: true,
      getResult: vi
        .fn()
        .mockResolvedValue({ result, access: { can_read_content: true } }),
      getArtifact: vi
        .fn()
        .mockResolvedValue({ artifact, access: { can_read_content: true } }),
      listArtifacts: vi.fn().mockResolvedValue({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      }),
      readRange: vi
        .fn()
        .mockImplementation(async (_artifact, offset: number, length: number) =>
          new TextEncoder().encode('hello').slice(offset, offset + length),
        ),
      downloadArtifact: vi.fn().mockResolvedValue(undefined),
    };
    provider = { toolResults: reader } as ManagedAgentProvider;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };

  async function render(
    sessionId = 'session-1',
    initialItemId?: string,
    openRequestId?: number,
    floating = false,
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            key={sessionId}
            reader={reader}
            provider={provider}
            running={false}
            sessionId={sessionId}
            clientId="client"
            initialItemId={initialItemId}
            openRequestId={openRequestId}
            floating={floating}
            onClose={onClose}
          />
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

  it('opens the tool-results tab docked and renders reader content', async () => {
    await render();
    const aside = document.body.querySelector('aside');
    expect(aside).toBeTruthy();
    expect(aside?.className).not.toContain('panelDrawer');
    const tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Outputs']);
    expect(reader.listArtifacts).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ clientId: 'client' }),
    );
    expect(
      document.body.querySelector('[data-managed-output-bytes]'),
    ).toBeTruthy();
  });

  it('scopes a tab to the initial item and keeps both scopes', async () => {
    await render('session-1', 'item-1');
    expect(reader.getResult).toHaveBeenCalledWith(
      'session-1',
      'item-1',
      expect.objectContaining({ clientId: 'client' }),
    );
    expect(
      document.body.querySelector('[data-managed-tool-result="result-1"]'),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-testid="right-panel-empty-actions"]'),
    ).toBeNull();
  });

  it('falls back to the empty state after closing the last tab and reopens from it', async () => {
    await render();
    const close = buttonByName('Close Outputs');
    expect(close).toBeTruthy();
    await act(async () => {
      close!.click();
      await flush();
    });
    expect(
      document.body.querySelector('[data-testid="right-panel-empty-actions"]'),
    ).toBeTruthy();
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(0);
    const action = [...document.body.querySelectorAll('button')].find((node) =>
      node.textContent?.startsWith('Outputs'),
    )!;
    await act(async () => {
      action.click();
      await flush();
    });
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(1);
  });

  it('lists the contribution in the add menu while a tab is active', async () => {
    await render();
    const add = buttonByName('Add panel');
    expect(add).toBeTruthy();
    await act(async () => {
      add!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await flush();
    });
    const items = [...document.body.querySelectorAll('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual(['Outputs']);
    await act(async () => {
      items[0]!.click();
      await flush();
    });
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(1);
  });

  it('closes the panel through the header toggle', async () => {
    await render();
    const toggle = buttonByName('Toggle right panel');
    await act(async () => {
      toggle!.click();
      await flush();
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('never carries tabs across sessions', async () => {
    await render('session-1', 'item-1');
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(1);
    await render('session-2');
    expect(reader.listArtifacts).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ clientId: 'client' }),
    );
    const tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(1);
    expect(
      document.body.querySelector('[data-managed-tool-result="result-1"]'),
    ).toBeNull();
  });

  it('floats as a drawer on large screens when the host asks for it', async () => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            key="session-1"
            reader={reader}
            provider={provider}
            running={false}
            sessionId="session-1"
            clientId="client"
            floating
            onClose={onClose}
          />
        </I18nProvider>,
      );
      await flush();
    });
    expect(document.body.querySelector('aside')?.className).toContain(
      'panelDrawer',
    );
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
  });

  it('keeps the user-selected tab when a catalog rebuild changes t', async () => {
    await render('session-1', 'item-1');
    const add = buttonByName('Add panel');
    await act(async () => {
      add!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await flush();
    });
    const item = [...document.body.querySelectorAll('[role="menuitem"]')].find(
      (node) => node.textContent === 'Outputs',
    )!;
    await act(async () => {
      item.click();
      await flush();
    });
    const tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <ManagedRightPanel
            key="session-1"
            reader={reader}
            provider={provider}
            running={false}
            sessionId="session-1"
            clientId="client"
            initialItemId="item-1"
            onClose={onClose}
          />
        </I18nProvider>,
      );
      await flush();
      // Let the lazy zh-CN catalog land so `t` (and openTab) really rebuilds.
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await flush();
    });
    const after = [...document.body.querySelectorAll('[role="tab"]')];
    expect(after.length).toBe(2);
    expect(after[1]?.getAttribute('aria-selected')).toBe('true');
  });

  it('opens a new scoped tab on same-key re-render when initialItemId changes', async () => {
    await render('session-1', 'item-1', 1);
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(1);
    await render('session-1', 'item-2', 2);
    const tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('false');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(reader.getResult).toHaveBeenCalledWith(
      'session-1',
      'item-2',
      expect.objectContaining({ clientId: 'client' }),
    );
  });

  it('refocuses and reopens the same item when openRequestId advances', async () => {
    await render('session-1', 'item-1', 1);
    const add = buttonByName('Add panel');
    await act(async () => {
      add!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await flush();
    });
    const menuItem = [
      ...document.body.querySelectorAll('[role="menuitem"]'),
    ].find((node) => node.textContent === 'Outputs')!;
    await act(async () => {
      menuItem.click();
      await flush();
    });
    let tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');

    // Re-requesting item-1 with a new token refocuses its tab without duplicating it.
    await render('session-1', 'item-1', 2);
    tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');

    // Closing item-1 falls back to the neighbour tab; re-requesting item-1 reopens it.
    const closeButtons = [
      ...document.body.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Close Outputs"]',
      ),
    ];
    await act(async () => {
      closeButtons[0]!.click();
      await flush();
    });
    tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(1);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');

    await render('session-1', 'item-1', 3);
    tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
  });

  it('resets drawer fullscreen when transitioning back to docked', async () => {
    await render('session-1', undefined, 1, true);
    const fullscreenButton = buttonByName('Fullscreen');
    expect(fullscreenButton).toBeTruthy();
    await act(async () => {
      fullscreenButton!.click();
      await flush();
    });
    expect(document.body.querySelector('aside')?.className).toContain(
      'panelFullscreen',
    );
    await render('session-1', undefined, 1, false);
    const dockedAside = document.body.querySelector('aside');
    expect(dockedAside?.className).not.toContain('panelDrawer');
    expect(dockedAside?.className).not.toContain('panelFullscreen');
    expect(buttonByName('Exit fullscreen')).toBeUndefined();
  });

  it('renders the drawer variant below the dock breakpoint and closes on Escape', async () => {
    stubMatchMedia(false);
    await render();
    const aside = document.body.querySelector('aside');
    expect(aside?.className).toContain('panelDrawer');
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await flush();
    });
    expect(onClose).toHaveBeenCalled();
  });
});
