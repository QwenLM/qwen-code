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
import type { ManagedAgentProvider } from './managed-agent-provider';
import { artifact, result } from './managed-tool-result.test-fixtures';
import { task } from './managed-task.test-fixtures';

const mocks = vi.hoisted(() => ({
  onToolResultOpen: undefined as ((itemId: string) => void) | undefined,
  onTurnOutputOpen: undefined as
    | ((request: { kind: string; artifactId?: string }) => void)
    | undefined,
  turnArtifactsHistory: [] as Array<
    ReadonlyMap<string, readonly unknown[]> | undefined
  >,
  lastMessagesLength: 0,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

vi.mock('../MessageList', () => ({
  MessageList: ({
    messages,
    onToolResultOpen,
    onTurnOutputOpen,
    turnArtifacts,
  }: {
    messages?: readonly unknown[];
    onToolResultOpen?: (itemId: string) => void;
    onTurnOutputOpen?: (request: { kind: string; artifactId?: string }) => void;
    turnArtifacts?: ReadonlyMap<string, readonly unknown[]>;
  }) => {
    mocks.onToolResultOpen = onToolResultOpen;
    mocks.onTurnOutputOpen = onTurnOutputOpen;
    mocks.lastMessagesLength = messages?.length ?? 0;
    mocks.turnArtifactsHistory.push(turnArtifacts);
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
import {
  emptyManagedEventStream,
  makeManagedSessionSummary as makeSummary,
  makeManagedSessionTranscript as makeTranscript,
} from './managed-sessions-page.test-helpers';
import {
  openRightPanelAddMenu,
  stubMatchMedia,
} from './managed-right-panel.test-helpers';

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
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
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
    window.localStorage.clear();
    mocks.onToolResultOpen = undefined;
    mocks.onTurnOutputOpen = undefined;
    mocks.turnArtifactsHistory = [];
    mocks.lastMessagesLength = 0;
    stubMatchMedia(true);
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

    const outputsButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );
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
    expect(grid.style.gridTemplateColumns).toContain('minmax(320px,500px)');

    // Open the wide task panel: it owns the 360px dock column, so the right
    // panel must float as a drawer instead of double-docking.
    const tasksButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-environment-toggle]',
    );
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
    expect(grid.style.gridTemplateColumns).not.toContain('minmax(320px,500px)');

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
    expect(grid.style.gridTemplateColumns).toContain('minmax(320px,500px)');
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

    const outputsButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );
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
      'minmax(0,1fr) minmax(320px,500px)',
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
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )!
        .click();
      await flush();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-environment-toggle]',
        )!
        .click();
      await flush();
    });
    const aside = document.body.querySelector(
      'aside[aria-label="Right panel"]',
    );
    expect(aside).toBeTruthy();
    expect(aside?.className).not.toContain('panelDrawer');
    const grid = aside!.parentElement as HTMLElement;
    expect(grid.style.gridTemplateColumns).toContain('minmax(320px,500px)');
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

  it('keeps ManagedDeliverablePanel and ManagedRightPanel mutually exclusive across opens', async () => {
    const base = makeProvider();
    const deliverable = {
      id: 'deliv-1',
      object: 'agent.deliverable' as const,
      session_id: 's1',
      kind: 'file' as const,
      storage: 'workspace' as const,
      source: 'hook' as const,
      status: 'available' as const,
      content_status: 'available' as const,
      title: 'report.md',
      workspace_path: 'reports/report.md',
      mime_type: 'text/markdown',
      size_bytes: 512,
      revision: 1,
      turn_id: 'turn-1',
      turn_attributions: [],
      can_read_content: true,
      created_at: 1700000001000,
      updated_at: 1700000002000,
    };
    const provider: ManagedAgentProvider = {
      ...base,
      getTranscript: vi.fn().mockResolvedValue({
        lastEventId: 1,
        events: [
          {
            id: 1,
            at: 1700000001000,
            type: 'accepted',
            sessionId: 's1',
            turnId: 'turn-1',
            data: { prompt: [{ type: 'text', text: 'Generate report' }] },
          },
        ],
      }),
      deliverables: {
        query: vi.fn().mockResolvedValue({
          data: [deliverable],
          nextCursor: null,
          hasMore: false,
        }),
        downloadContent: vi.fn(),
      },
    };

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

    const deliverablesBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-artifacts-entry]',
    )!;
    expect(deliverablesBtn).toBeTruthy();

    // Opening deliverable panel docks it in the grid on wide screens.
    await act(async () => {
      deliverablesBtn.click();
      await flush();
    });
    const deliverablePanel = document.body.querySelector(
      '[data-testid="managed-deliverable-panel"]',
    );
    expect(deliverablePanel).toBeTruthy();
    expect(
      deliverablePanel?.closest('[data-slot="drawer-content"]'),
    ).toBeNull();
    const grid = container.querySelector<HTMLDivElement>('div.grid');
    expect(grid?.style.gridTemplateColumns).toContain('360px');

    // Opening a tool result in ManagedRightPanel closes ManagedDeliverablePanel.
    const openItem1 = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-item-1"]',
    )!;
    await act(async () => {
      openItem1.click();
      await flush();
    });
    expect(
      document.body.querySelector('[data-testid="managed-deliverable-panel"]'),
    ).toBeNull();
    expect(
      document.body.querySelector('[data-managed-tool-result="res-item-1"]'),
    ).toBeTruthy();

    // Opening a deliverable from a turn output closes ManagedRightPanel.
    await act(async () => {
      mocks.onTurnOutputOpen?.({ kind: 'artifact', artifactId: 'deliv-1' });
      await flush();
    });
    expect(
      document.body.querySelector('[data-testid="managed-deliverable-panel"]'),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-managed-tool-result="res-item-1"]'),
    ).toBeNull();

    // Toggling right panel via header trigger closes ManagedDeliverablePanel,
    // and clicking again opens ManagedRightPanel.
    const rightPanelTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    )!;
    await act(async () => {
      rightPanelTrigger.click();
      await flush();
    });
    expect(
      document.body.querySelector('[data-testid="managed-deliverable-panel"]'),
    ).toBeNull();
    await act(async () => {
      rightPanelTrigger.click();
      await flush();
    });
    expect(
      document.body.querySelector('aside[aria-label="Right panel"]'),
    ).toBeTruthy();
  });

  it('renders ManagedDeliverablePanel inside a mobile Drawer without inline gridTemplateColumns on narrow screens', async () => {
    stubMatchMedia(false);
    const base = makeProvider();
    const provider: ManagedAgentProvider = {
      ...base,
      deliverables: {
        query: vi.fn().mockResolvedValue({
          data: [
            {
              id: 'deliv-narrow',
              object: 'agent.deliverable',
              session_id: 's1',
              kind: 'file',
              storage: 'workspace',
              source: 'hook',
              status: 'available',
              content_status: 'available',
              title: 'mobile.md',
              workspace_path: 'mobile.md',
              mime_type: 'text/markdown',
              size_bytes: 128,
              revision: 1,
              can_read_content: true,
              created_at: 1700000001000,
              updated_at: 1700000002000,
              turn_attributions: [],
            },
          ],
          nextCursor: null,
          hasMore: false,
        }),
        downloadContent: vi.fn(),
      },
    };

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

    const deliverablesBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-artifacts-entry]',
    )!;
    await act(async () => {
      deliverablesBtn.click();
      await flush();
    });

    const grid = container.querySelector<HTMLDivElement>('div.grid');
    expect(grid?.style.gridTemplateColumns).toBe('');
    const deliverablePanel = document.body.querySelector(
      '[data-testid="managed-deliverable-panel"]',
    );
    expect(deliverablePanel).toBeTruthy();
    expect(
      deliverablePanel?.closest('[data-slot="drawer-content"]'),
    ).toBeTruthy();
  });

  it('preserves turnArtifacts Map and per-turn array references across streaming assistant deltas', async () => {
    const streamQueue: Array<{ id: number; text: string }> = [];
    let notifyStream: (() => void) | null = null;
    let done = false;
    let nextEventId = 3;
    const emitDelta = (text: string) => {
      streamQueue.push({ id: nextEventId++, text });
      notifyStream?.();
    };
    const finishStream = () => {
      done = true;
      notifyStream?.();
    };

    const base = makeProvider();
    const provider: ManagedAgentProvider = {
      ...base,
      getTranscript: vi.fn().mockResolvedValue({
        lastEventId: 2,
        events: [
          {
            id: 1,
            at: 1700000001000,
            type: 'accepted',
            sessionId: 's1',
            turnId: 'turn-1',
            data: { prompt: [{ type: 'text', text: 'Write report' }] },
          },
          {
            id: 2,
            at: 1700000002000,
            type: 'assistant_delta',
            sessionId: 's1',
            turnId: 'turn-1',
            data: { text: 'Working' },
          },
        ],
      }),
      subscribeEvents: vi.fn(async function* (
        _sessionId: string,
        options: { signal: AbortSignal },
      ) {
        while (!done && !options.signal.aborted) {
          if (streamQueue.length === 0) {
            const { promise, resolve } = Promise.withResolvers<void>();
            notifyStream = resolve;
            options.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
            await promise;
            notifyStream = null;
            continue;
          }
          const next = streamQueue.shift()!;
          yield {
            id: next.id,
            at: 1700000002000 + next.id,
            type: 'assistant_delta' as const,
            sessionId: 's1',
            turnId: 'turn-1',
            data: { text: next.text },
          };
        }
      }),
      deliverables: {
        query: vi.fn().mockResolvedValue({
          data: [
            {
              id: 'deliv-stream',
              object: 'agent.deliverable',
              session_id: 's1',
              kind: 'file',
              storage: 'workspace',
              source: 'hook',
              status: 'available',
              content_status: 'available',
              title: 'report.md',
              workspace_path: 'report.md',
              mime_type: 'text/markdown',
              turn_attributions: [],
              size_bytes: 256,
              revision: 1,
              turn_id: 'turn-1',
              can_read_content: true,
              created_at: 1700000001000,
              updated_at: 1700000002000,
            },
          ],
          nextCursor: null,
          hasMore: false,
        }),
        downloadContent: vi.fn(),
      },
    };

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

    const initialMap = mocks.turnArtifactsHistory.at(-1);
    expect(initialMap).toBeDefined();
    expect(initialMap!.size).toBe(1);
    const [initialTurnKey, initialItems] = [...initialMap!.entries()][0]!;

    mocks.turnArtifactsHistory = [];
    await act(async () => {
      emitDelta(' on it');
      await flush();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    await act(async () => {
      emitDelta('...');
      finishStream();
      await flush();
    });

    expect(mocks.turnArtifactsHistory.length).toBeGreaterThanOrEqual(2);
    for (const seenMap of mocks.turnArtifactsHistory) {
      expect(seenMap).toBe(initialMap);
      expect(seenMap?.get(initialTurnKey)).toBe(initialItems);
    }
  });

  it('focuses the catalog detail and returns to the original opener on close', async () => {
    const base = makeProvider();
    const provider: ManagedAgentProvider = {
      ...base,
      getTranscript: vi.fn().mockResolvedValue({
        lastEventId: 1,
        events: [
          {
            id: 1,
            at: 1700000000000,
            type: 'tool_completed',
            sessionId: 's1',
            turnId: 'turn-1',
            data: {
              itemId: 'item-1',
              toolName: 'run_shell_command',
              title: 'Run command',
              result: { ...result, session_id: 's1' },
            },
          },
        ],
      }),
    };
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

    const outputsButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle right panel"]',
    );
    expect(outputsButton).toBeTruthy();
    outputsButton!.focus();
    await act(async () => {
      outputsButton!.click();
      await flush();
    });
    const labels = await openRightPanelAddMenu(document.body);
    expect(labels).toContain('Session results');
    const catalogItem = [
      ...document.body.querySelectorAll('[role="menuitem"]'),
    ].find((node) => node.textContent?.trim() === 'Session results');
    expect(catalogItem).toBeTruthy();
    await act(async () => {
      (catalogItem as HTMLElement).click();
      await flush();
    });

    const entry = document.body.querySelector<HTMLButtonElement>(
      '[data-managed-result-catalog-item="item-1"]',
    );
    expect(entry).toBeTruthy();
    entry!.focus();
    await act(async () => {
      entry!.click();
      await flush();
    });
    const activeTab = [
      ...document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((tab) => tab.getAttribute('aria-selected') === 'true');
    expect(activeTab?.textContent?.trim()).toBe('Outputs · item-1');
    expect(document.activeElement).toBe(activeTab);
    expect(provider.toolResults!.getResult).toHaveBeenCalledWith(
      's1',
      'item-1',
      expect.objectContaining({ clientId: expect.any(String) }),
    );

    const close = document.body.querySelector<HTMLButtonElement>(
      'aside[aria-label="Right panel"] button[aria-label="Toggle right panel"]',
    );
    await act(async () => {
      close!.click();
      await flush();
    });
    expect(document.activeElement).toBe(outputsButton);
  });
});
