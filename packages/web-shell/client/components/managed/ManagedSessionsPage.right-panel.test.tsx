// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import { artifact, result } from './managed-tool-result.test-fixtures';
import { task } from './managed-task.test-fixtures';

const mocks = vi.hoisted(() => ({
  onToolResultOpen: undefined as ((itemId: string) => void) | undefined,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

vi.mock('../MessageList', () => ({
  MessageList: ({
    onToolResultOpen,
  }: {
    onToolResultOpen?: (itemId: string) => void;
  }) => {
    mocks.onToolResultOpen = onToolResultOpen;
    return (
      <div data-testid="mock-message-list">
        <button
          type="button"
          data-testid="open-item-1"
          onClick={() => onToolResultOpen?.('item-1')}
        >
          Open item 1
        </button>
        <button
          type="button"
          data-testid="open-item-2"
          onClick={() => onToolResultOpen?.('item-2')}
        >
          Open item 2
        </button>
      </div>
    );
  },
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef(() => <div data-testid="mock-chat-editor" />),
  };
});

import { ManagedSessionsPage } from './ManagedSessionsPage';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';

function makeSummary(
  sessionId = 's1',
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    activeTurnId: 'p1',
    title: `Task ${sessionId}`,
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: {
      canSend: true,
      canCancel: false,
      artifacts: true,
      tasks: true,
    },
    ...extra,
  };
}

function makeTranscript(): ManagedAgentSessionTranscript {
  return {
    events: [],
    lastEventId: 0,
  };
}

function makeProvider(): ManagedAgentProvider {
  const session = makeSummary('s1');
  const reader = {
    canDownload: true,
    getResult: vi.fn().mockImplementation(async (_sid: string, id: string) => ({
      result: { ...result, item_id: id, id: `res-${id}` },
      access: { can_read_content: true },
    })),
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
      .mockImplementation(async (_art, offset: number, length: number) =>
        new TextEncoder().encode('hello').slice(offset, offset + length),
      ),
    downloadArtifact: vi.fn().mockResolvedValue(undefined),
  };
  return {
    storageKey: 'test-managed-rp',
    listSessions: vi.fn().mockResolvedValue({
      sessions: [session],
      nextCursor: undefined,
      hasMore: false,
    }),
    getSession: vi.fn().mockResolvedValue(session),
    getTranscript: vi.fn().mockResolvedValue(makeTranscript()),
    subscribeEvents: vi.fn().mockReturnValue(() => {}),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    toolResults: reader,
    tasks: {
      list: vi.fn().mockResolvedValue({ data: [task], hasMore: false }),
      get: vi.fn().mockResolvedValue(task),
    },
  } as unknown as ManagedAgentProvider;
}

describe('ManagedSessionsPage right-panel wiring', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    mocks.onToolResultOpen = undefined;
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('1001'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };

  function buttonByText(label: string) {
    return [
      ...document.body.querySelectorAll<HTMLButtonElement>('button'),
    ].find(
      (node) =>
        node.textContent?.trim() === label ||
        node.getAttribute('aria-label') === label,
    );
  }

  it('floats the right panel as a drawer without adding a dock column while the wide task panel is open', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 1400,
      height: 900,
      top: 0,
      left: 0,
      bottom: 900,
      right: 1400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      );
      await flush();
    });

    const outputsButton = buttonByText('Outputs');
    expect(outputsButton).toBeTruthy();
    await act(async () => {
      outputsButton!.click();
      await flush();
    });

    const dockedAside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(dockedAside).toBeTruthy();
    expect(dockedAside?.className).not.toContain('panelDrawer');
    const grid = dockedAside!.parentElement as HTMLElement;
    expect(grid.style.gridTemplateColumns).toContain('minmax(320px,420px)');

    // Open the wide task panel: it owns the 360px dock column, so the right
    // panel must float as a drawer instead of double-docking.
    const tasksButton = buttonByText('Session tasks');
    expect(tasksButton).toBeTruthy();
    await act(async () => {
      tasksButton!.click();
      await flush();
    });

    const floatingAside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(floatingAside?.className).toContain('panelDrawer');
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
    expect(grid.style.gridTemplateColumns).toContain('360px');
    expect(grid.style.gridTemplateColumns).not.toContain('minmax(320px,420px)');

    // Closing the task panel hands the dock column back to the right panel
    // without stealing focus from the tasks button back to the sessions nav.
    tasksButton!.focus();
    await act(async () => {
      tasksButton!.click();
      await flush();
    });
    const restoredAside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(restoredAside).toBeTruthy();
    expect(restoredAside?.className).not.toContain('panelDrawer');
    expect(grid.style.gridTemplateColumns).toContain('minmax(320px,420px)');
    expect(document.activeElement).toBe(tasksButton);
  });

  it('drops the sidebar track from the docked template in gateway mode', async () => {
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedGatewayContext.Provider value={true}>
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={vi.fn()}
              managedAgentProvider={provider}
            />
          </ManagedGatewayContext.Provider>
        </I18nProvider>,
      );
      await flush();
    });

    const outputsButton = buttonByText('Outputs');
    expect(outputsButton).toBeTruthy();
    await act(async () => {
      outputsButton!.click();
      await flush();
    });

    const aside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(aside).toBeTruthy();
    const grid = aside!.parentElement as HTMLElement;
    // Gateway renders no sidebar grid child, so the docked template must carry
    // only two tracks; a three-track template crushes the chat to 180-240px.
    expect(grid.style.gridTemplateColumns).toBe(
      'minmax(0,1fr) minmax(320px,420px)',
    );
    expect(grid.children.length).toBe(2);
  });

  it('keeps the right panel docked when the task panel is a narrow dialog (wideTasks is false)', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 1050,
      height: 900,
      top: 0,
      left: 0,
      bottom: 900,
      right: 1050,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      );
      await flush();
    });
    await act(async () => {
      buttonByText('Outputs')!.click();
      await flush();
    });
    await act(async () => {
      buttonByText('Session tasks')!.click();
      await flush();
    });
    const aside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(aside).toBeTruthy();
    expect(aside?.className).not.toContain('panelDrawer');
    const grid = aside!.parentElement as HTMLElement;
    expect(grid.style.gridTemplateColumns).toContain('minmax(320px,420px)');
  });

  it('omits inline dock grid columns below the 1001px dock breakpoint and restores drawer focus to the opener', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      );
      await flush();
    });

    const openItem1 = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-item-1"]',
    )!;
    openItem1.focus();
    await act(async () => {
      openItem1.click();
      await flush();
    });

    const aside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(aside?.className).toContain('panelDrawer');
    const grid = container.querySelector('div.grid') as HTMLElement;
    expect(grid.style.gridTemplateColumns).toBe('');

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
    // Radix FocusScope dispatches onCloseAutoFocus inside a setTimeout(0) cleanup;
    // wait for the macrotask instead of asserting synchronously after microtasks.
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(openItem1);
    });
  });

  it('visually closes a portaled drawer during interactive=false dips while preserving open tabs', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            interactive
          />
        </I18nProvider>,
      );
      await flush();
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-item-1"]')!
        .click();
      await flush();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-item-2"]')!
        .click();
      await flush();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(2);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            interactive={false}
          />
        </I18nProvider>,
      );
      await flush();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            interactive
          />
        </I18nProvider>,
      );
      await flush();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy();
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(2);
  });

  it('restores opener focus when closing the docked panel via the chat-header right-panel toggle', async () => {
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            hostSessionOnly
          />
        </I18nProvider>,
      );
      await flush();
    });

    const openItem1 = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-item-1"]',
    )!;
    openItem1.focus();
    await act(async () => {
      openItem1.click();
      await flush();
    });
    const aside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(aside).toBeTruthy();
    const tab = aside!.querySelector<HTMLButtonElement>('[role="tab"]')!;
    tab.focus();
    expect(aside!.contains(document.activeElement)).toBe(true);

    // Click the chat-header toggle button (outside the aside) without manually
    // focusing it, mirroring Safari where clicking a button does not focus it.
    const headerToggle = [
      ...document.body.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Toggle right panel"]',
      ),
    ].find((node) => !aside!.contains(node));
    expect(headerToggle).toBeTruthy();
    await act(async () => {
      headerToggle!.click();
      await flush();
    });
    expect(
      document.body.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(openItem1);
  });

  it('restores opener focus when closing the mobile drawer via the chat-header right-panel toggle', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            hostSessionOnly
            interactive
          />
        </I18nProvider>,
      );
      await flush();
    });

    const openItem1 = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-item-1"]',
    )!;
    openItem1.focus();
    await act(async () => {
      openItem1.click();
      await flush();
    });
    const aside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(aside?.className).toContain('panelDrawer');
    const tab = aside!.querySelector<HTMLButtonElement>('[role="tab"]')!;
    tab.focus();
    expect(aside!.contains(document.activeElement)).toBe(true);

    const headerToggle = [
      ...document.body.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Toggle right panel"]',
      ),
    ].find((node) => !aside!.contains(node));
    expect(headerToggle).toBeTruthy();
    await act(async () => {
      headerToggle!.click();
      await flush();
    });
    expect(
      document.body.querySelector('aside[aria-label="Right panel"]'),
    ).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(openItem1);
    });
  });

  it('preserves open tabs across transient interactive dips', async () => {
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            interactive
          />
        </I18nProvider>,
      );
      await flush();
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-item-1"]')!
        .click();
      await flush();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-item-2"]')!
        .click();
      await flush();
    });
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(2);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            interactive={false}
          />
        </I18nProvider>,
      );
      await flush();
    });
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            interactive
          />
        </I18nProvider>,
      );
      await flush();
    });
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(2);
  });

  it('re-focuses and reopens the same tool-result item when triggered again on a mounted panel', async () => {
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId="s1"
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
          />
        </I18nProvider>,
      );
      await flush();
    });

    const openItem1 = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-item-1"]',
    )!;
    const openItem2 = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-item-2"]',
    )!;

    await act(async () => {
      openItem1.click();
      await flush();
    });
    expect(
      document.body.querySelector('[data-managed-tool-result="res-item-1"]'),
    ).toBeTruthy();

    // Switch scope to item-2 on the same mounted panel.
    await act(async () => {
      openItem2.click();
      await flush();
    });
    let tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(
      document.body.querySelector('[data-managed-tool-result="res-item-2"]'),
    ).toBeTruthy();

    // Re-clicking item-1 re-focuses its existing tab instead of being a no-op.
    await act(async () => {
      openItem1.click();
      await flush();
    });
    tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(
      document.body.querySelector('[data-managed-tool-result="res-item-1"]'),
    ).toBeTruthy();

    // Closing item-1 and re-clicking item-1 reopens its tab.
    const closeItem1 = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Close Outputs · item-1"]',
    )!;
    await act(async () => {
      closeItem1.click();
      await flush();
    });
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(1);

    await act(async () => {
      openItem1.click();
      await flush();
    });
    tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(2);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(
      document.body.querySelector('[data-managed-tool-result="res-item-1"]'),
    ).toBeTruthy();
  });
});
