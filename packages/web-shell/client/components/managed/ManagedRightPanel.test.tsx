// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedRightPanel } from './ManagedRightPanel';
import {
  flushManagedPanel as flush,
  stubMatchMedia,
} from './managed-right-panel.test-helpers';
import { artifact, result } from './managed-tool-result.test-fixtures';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedToolResultReader } from './managed-tool-result-types';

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

  async function render(
    sessionId = 'session-1',
    initialItemId?: string,
    openRequestId?: number,
    floating = false,
    options: {
      language?: 'en' | 'zh-CN' | 'ar';
      restoreFocus?: () => void;
    } = {},
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={options.language ?? 'en'}>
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
            restoreFocus={options.restoreFocus}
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
    const panel = document.body.querySelector('[role="tabpanel"]');
    expect(panel).toBeTruthy();
    expect(panel?.id).toBeTruthy();
    expect(tabs[0]?.getAttribute('aria-controls')).toBe(panel?.id);
    expect(panel?.getAttribute('aria-labelledby')).toBe(tabs[0]?.id);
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
    const items = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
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
    const item = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((node) => node.textContent === 'Outputs')!;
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

  it('opens a new scoped tab on same-key re-render when initialItemId changes with distinct tab labels', async () => {
    await render('session-1', 'item-1', 1);
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(1);
    await render('session-1', 'item-2', 2);
    const tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Outputs · item-1',
      'Outputs · item-2',
    ]);
    expect(
      document.body.querySelector(
        'button[aria-label="Close Outputs · item-1"]',
      ),
    ).toBeTruthy();
    expect(
      document.body.querySelector(
        'button[aria-label="Close Outputs · item-2"]',
      ),
    ).toBeTruthy();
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
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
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
    const closeItem1 = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Close Outputs · item-1"]',
    )!;
    await act(async () => {
      closeItem1.click();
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

  it('keeps selection on inactive-tab close and falls back to the next neighbour on middle active-tab close', async () => {
    await render('session-1', 'item-1', 1);
    await render('session-1', 'item-2', 2);
    const add = buttonByName('Add panel');
    await act(async () => {
      add!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      await flush();
    });
    const menuItem = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((node) => node.textContent === 'Outputs')!;
    await act(async () => {
      menuItem.click();
      await flush();
    });
    let tabs = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Outputs · item-1',
      'Outputs · item-2',
      'Outputs',
    ]);

    // Select tab 0, close inactive tab 1 -> tab 0 must remain active.
    await act(async () => {
      tabs[0]!.click();
      await flush();
    });
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Close Outputs · item-2"]',
        )!
        .click();
      await flush();
    });
    tabs = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Outputs · item-1',
      'Outputs',
    ]);
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual([
      'true',
      'false',
    ]);

    // Reopen a third tab, select middle tab (index 1), close it -> next neighbour (index 1) activates, not tab 0.
    await render('session-1', 'item-3', 3);
    tabs = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Outputs · item-1',
      'Outputs',
      'Outputs · item-3',
    ]);
    await act(async () => {
      tabs[1]!.click();
      await flush();
    });
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('button[aria-label="Close Outputs"]')!
        .click();
      await flush();
    });
    tabs = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Outputs · item-1',
      'Outputs · item-3',
    ]);
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
    ]);
  });

  it('preserves tab pagination and selection across tab switches without refetching', async () => {
    const second = { ...artifact, id: 'artifact-2', byte_length: 6 };
    vi.mocked(reader.listArtifacts)
      .mockResolvedValueOnce({
        data: [{ artifact, access: { can_read_content: true } }],
        hasMore: true,
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        data: [{ artifact: second, access: { can_read_content: true } }],
        hasMore: false,
        nextCursor: null,
      });
    await render('session-1', undefined, 1);
    const loadMore = buttonByName('Load more')!;
    await act(async () => {
      loadMore.click();
      await flush();
    });
    const secondBtn = [
      ...document.body.querySelectorAll<HTMLButtonElement>(
        'button[aria-pressed]',
      ),
    ].find((node) => node.textContent === 'stdout · 6 B')!;
    await act(async () => {
      secondBtn.click();
      await flush();
    });
    expect(secondBtn.getAttribute('aria-pressed')).toBe('true');
    expect(vi.mocked(reader.listArtifacts).mock.calls.length).toBe(2);

    // Open item-1 tab and switch back to the aggregate tab.
    await render('session-1', 'item-1', 2);
    const tabs = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ];
    await act(async () => {
      tabs[0]!.click();
      await flush();
    });
    expect(vi.mocked(reader.listArtifacts).mock.calls.length).toBe(2);
    const afterSecond = [
      ...document.body.querySelectorAll<HTMLButtonElement>(
        'button[aria-pressed]',
      ),
    ].find((node) => node.textContent === 'stdout · 6 B');
    expect(afterSecond?.getAttribute('aria-pressed')).toBe('true');
  });

  it('restores focus on docked close and skips restoreFocus during floating-to-docked hand-over', async () => {
    const restoreFocus = vi.fn();
    await render('session-1', undefined, 1, false, { restoreFocus });
    await render('session-1', undefined, 1, true, { restoreFocus });
    await render('session-1', undefined, 1, false, { restoreFocus });
    expect(restoreFocus).not.toHaveBeenCalled();

    const close = buttonByName('Toggle right panel')!;
    await act(async () => {
      close.click();
      await flush();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(restoreFocus).toHaveBeenCalledTimes(1);
  });

  it('caps mounted keep-alive tabs at 20 and evicts the least-recently-used inactive tab', async () => {
    const tabNames = () =>
      [...document.body.querySelectorAll('[role="tab"]')].map(
        (tab) => tab.textContent ?? '',
      );
    for (let i = 1; i <= 21; i++) {
      await render('session-1', `item-${i}`, i);
    }
    expect(tabNames().length).toBe(20);
    expect(tabNames().some((name) => name.endsWith('item-1'))).toBe(false);
    expect(tabNames().some((name) => name.endsWith('item-21'))).toBe(true);
    // Touch item-2 so it is no longer the least recent, then open item-22:
    // FIFO would drop item-2, LRU must drop item-3 instead.
    const item2 = [...document.body.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent?.endsWith('item-2'),
    )!;
    await act(async () => {
      item2.click();
      await flush();
    });
    await render('session-1', 'item-22', 22);
    expect(tabNames().length).toBe(20);
    expect(tabNames().some((name) => name.endsWith('item-2'))).toBe(true);
    expect(tabNames().some((name) => name.endsWith('item-3'))).toBe(false);
  });

  it('refreshes recency when the host re-opens an already-open tab', async () => {
    const tabNames = () =>
      [...document.body.querySelectorAll('[role="tab"]')].map(
        (tab) => tab.textContent ?? '',
      );
    for (let i = 1; i <= 21; i++) {
      await render('session-1', `item-${i}`, i);
    }
    // A transcript click re-opens an existing tab through openRequestId; that
    // open must refresh recency just like a select does.
    await render('session-1', 'item-2', 22);
    await render('session-1', 'item-22', 23);
    expect(tabNames().length).toBe(20);
    expect(tabNames().some((name) => name.endsWith('item-2'))).toBe(true);
    expect(tabNames().some((name) => name.endsWith('item-3'))).toBe(false);
  });

  it('touches recency when closing the active tab activates a neighbour', async () => {
    const tabNames = () =>
      [...document.body.querySelectorAll('[role="tab"]')].map(
        (tab) => tab.textContent ?? '',
      );
    for (let i = 1; i <= 21; i++) {
      await render('session-1', `item-${i}`, i);
    }
    const item2 = [...document.body.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent?.endsWith('item-2'),
    )!;
    await act(async () => {
      item2.click();
      await flush();
    });
    const closeItem2 = document.body.querySelector(
      'button[aria-label="Close Outputs · item-2"]',
    )!;
    await act(async () => {
      closeItem2.click();
      await flush();
    });
    // item-3 is now active via the close fallback; it must count as viewed.
    await render('session-1', 'item-22', 22);
    await render('session-1', 'item-23', 23);
    expect(tabNames().length).toBe(20);
    expect(tabNames().some((name) => name.endsWith('item-3'))).toBe(true);
    expect(tabNames().some((name) => name.endsWith('item-4'))).toBe(false);
  });

  it('composes two closes dispatched in the same task without resurrecting a tab', async () => {
    const tabNames = () =>
      [...document.body.querySelectorAll('[role="tab"]')].map(
        (tab) => tab.textContent ?? '',
      );
    for (let i = 1; i <= 3; i++) {
      await render('session-1', `item-${i}`, i);
    }
    const close1 = document.body.querySelector(
      'button[aria-label="Close Outputs · item-1"]',
    )!;
    const close2 = document.body.querySelector(
      'button[aria-label="Close Outputs · item-2"]',
    )!;
    await act(async () => {
      close1.click();
      close2.click();
      await flush();
    });
    expect(tabNames().some((name) => name.endsWith('item-1'))).toBe(false);
    expect(tabNames().some((name) => name.endsWith('item-2'))).toBe(false);
    expect(tabNames().some((name) => name.endsWith('item-3'))).toBe(true);
  });

  it('selects the nearest surviving neighbour when a same-task batch closes a preceding tab and the active tab', async () => {
    for (let i = 1; i <= 6; i++) {
      await render('session-1', `item-${i}`, i);
    }
    const active = [...document.body.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent?.endsWith('item-4'),
    )!;
    await act(async () => {
      active.click();
      await flush();
    });
    const close1 = document.body.querySelector(
      'button[aria-label="Close Outputs · item-1"]',
    )!;
    const close4 = document.body.querySelector(
      'button[aria-label="Close Outputs · item-4"]',
    )!;
    await act(async () => {
      close1.click();
      close4.click();
      await flush();
    });
    // The fallback index must come from the mirror too: reading it from
    // render-time state would skip the immediate neighbour (item-5).
    const selected = document.body.querySelector(
      '[role="tab"][aria-selected="true"]',
    );
    expect(selected?.textContent?.endsWith('item-5')).toBe(true);
  });

  it('ignores a second close of the same tab dispatched in the same task', async () => {
    for (let i = 1; i <= 3; i++) {
      await render('session-1', `item-${i}`, i);
    }
    const close3 = document.body.querySelector(
      'button[aria-label="Close Outputs · item-3"]',
    )!;
    await act(async () => {
      close3.click();
      close3.click();
      await flush();
    });
    const names = [...document.body.querySelectorAll('[role="tab"]')].map(
      (tab) => tab.textContent ?? '',
    );
    expect(names.some((name) => name.endsWith('item-3'))).toBe(false);
    const selected = document.body.querySelector(
      '[role="tab"][aria-selected="true"]',
    );
    expect(selected?.textContent?.endsWith('item-2')).toBe(true);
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

  it('renders the drawer with accessible title, autofocuses on genuine open, shrinks fullscreen on Escape, ignores IME Escape, and closes on plain Escape', async () => {
    stubMatchMedia(false);
    const trigger = document.createElement('button');
    trigger.textContent = 'Outputs trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    const restoreFocus = vi.fn();
    try {
      await render('session-1', undefined, 1, false, { restoreFocus });
      const aside = document.body.querySelector('aside');
      expect(aside?.className).toContain('panelDrawer');
      const dialog = document.body.querySelector('[role="dialog"]')!;
      expect(dialog).toBeTruthy();
      expect(dialog.getAttribute('data-vaul-drawer-direction')).toBe('right');
      const labelledBy = dialog.getAttribute('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      expect(document.getElementById(labelledBy!)?.textContent).toBe(
        'Right panel',
      );
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(trigger);

      // IME Escape (isComposing and keyCode 229) must not close the drawer.
      await act(async () => {
        const composing = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(composing, 'isComposing', { value: true });
        document.dispatchEvent(composing);
        const ime229 = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(ime229, 'keyCode', { value: 229 });
        document.dispatchEvent(ime229);
        await flush();
      });
      expect(onClose).not.toHaveBeenCalled();

      // Fullscreen + Escape shrinks fullscreen without closing.
      await act(async () => {
        buttonByName('Fullscreen')!.click();
        await flush();
      });
      expect(document.body.querySelector('aside')?.className).toContain(
        'panelFullscreen',
      );
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
        await flush();
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(document.body.querySelector('aside')?.className).not.toContain(
        'panelFullscreen',
      );

      // Plain Escape closes the drawer.
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
        await flush();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      trigger.remove();
    }
  });

  it('hands focus to Add panel when focus is unclaimed across the dock breakpoint', async () => {
    await render('session-1', undefined, undefined, true);
    (document.activeElement as HTMLElement | null)?.blur?.();
    expect(document.activeElement).toBe(document.body);
    await render('session-1', undefined, undefined, false);
    expect(document.activeElement).toBe(buttonByName('Add panel'));
  });

  it('hands focus into the drawer when the layout crosses from docked to floating', async () => {
    await render('session-1', undefined, 1, false);
    const dockedTarget = buttonByName('Add panel')!;
    expect(dockedTarget).toBeTruthy();
    dockedTarget.focus();
    expect(document.activeElement).toBe(dockedTarget);
    await render('session-1', undefined, 1, true);
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const drawerAdd = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Add panel"]',
    );
    expect(drawerAdd).not.toBeNull();
    expect(document.activeElement).toBe(drawerAdd);
  });

  it('keeps handoff focus when a floating drawer closes into docked layout', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Outputs trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    try {
      await render('session-1', undefined, 1, true);
      const dialog = document.body.querySelector('[role="dialog"]');
      expect(dialog?.contains(document.activeElement)).toBe(true);
      await render('session-1', undefined, 1, false);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const dockedTarget = buttonByName('Add panel');
      expect(dockedTarget).not.toBeNull();
      expect(document.activeElement).toBe(dockedTarget);
      expect(document.activeElement).not.toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it('does not steal focus when a docked panel becomes a drawer again', async () => {
    await render('session-1', undefined, 1, true);
    await render('session-1', undefined, 1, false);
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    try {
      expect(document.activeElement).toBe(input);
      await render('session-1', undefined, 1, true);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(document.activeElement).toBe(input);
    } finally {
      input.remove();
    }
  });

  it('anchors the drawer on the left for RTL languages', async () => {
    stubMatchMedia(false);
    await render('session-1', undefined, 1, false, { language: 'ar' });
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('data-vaul-drawer-direction')).toBe('left');
  });

  it('cancels an unspent trajectory jump when the Trajectory tab is closed', async () => {
    const consume = vi.fn();
    provider = {
      storageKey: 'java:panel-close',
      toolResults: reader,
      getTranscript: vi.fn(async () => ({
        events: [],
        lastEventId: 0,
        history: 'items' as const,
      })),
    } as unknown as ManagedAgentProvider;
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
            initialKind="trajectory"
            trajectoryNavigation={{
              sessionId: 'session-1',
              target: { records: ['item_tool_1'] },
              consume,
              locate: () => true,
            }}
            onClose={onClose}
          />
        </I18nProvider>,
      );
      await flush();
    });
    const close = buttonByName('Close Trajectory');
    expect(close).toBeTruthy();
    await act(async () => {
      close!.click();
      await flush();
    });
    expect(consume).toHaveBeenCalledTimes(1);
  });
});
