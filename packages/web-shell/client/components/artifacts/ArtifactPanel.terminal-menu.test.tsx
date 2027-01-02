/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ArtifactPanel, type ArtifactPanelTab } from './ArtifactPanel';
import type { DaemonClient } from '@qwen-code/sdk/daemon';

vi.mock('../terminal/TerminalPanel', () => ({
  TerminalPanel: ({
    onManage,
  }: {
    onManage?: (trigger?: HTMLElement) => void;
  }) =>
    onManage ? (
      <div role="alert">
        <button
          type="button"
          onClick={(event) => onManage(event.currentTarget)}
        >
          Manage from alert
        </button>
      </div>
    ) : null,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useWorkspace: () => ({ capabilities: {} }),
  useWorkspaceActions: () => ({}),
  useActions: () => ({}),
  useConnection: () => ({}),
}));

const container = document.createElement('div');
let root: ReturnType<typeof createRoot>;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function renderMenu(
  options:
    | {
        openMenu?: boolean;
        empty?: boolean;
        tabs?: ArtifactPanelTab[];
        activeTabId?: string;
        rename?: boolean;
        terminalScope?: { cwd: string } | undefined;
      }
    | boolean = {},
  empty = false,
) {
  const resolved =
    typeof options === 'boolean' ? { openMenu: options, empty } : options;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const create = vi.fn();
  const rename = vi.fn();
  document.body.appendChild(container);
  root = createRoot(container);
  const tabs = resolved.empty
    ? []
    : (resolved.tabs ?? [
        {
          id: 'term',
          kind: 'terminal',
          title: 'Shell',
          workspaceCwd: '/workspace',
        },
      ]);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={tabs}
          terminalScope={resolved.terminalScope ?? { cwd: '/workspace' }}
          workspaceCwd="/workspace"
          activeTabId={
            resolved.empty
              ? null
              : (resolved.activeTabId ?? tabs[0]?.id ?? 'term')
          }
          reviewChanges={[]}
          selectedReviewPath={null}
          onCreateTerminal={create}
          onRenameTerminal={resolved.rename === false ? undefined : rename}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  );
  if (resolved.openMenu !== false && trigger) {
    trigger.focus();
    act(() => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
  }
  return { create, rename };
}

function menuLabels(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).map((node) => node.textContent ?? '');
}

function click(label: string) {
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"], button'),
  ).find((element) => element.textContent === label);
  act(() => item!.click());
}

async function openManagerFromMenu(scope: Document | ShadowRoot) {
  const manage = Array.from(
    scope.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent === 'Manage terminals')!;
  vi.useFakeTimers();
  try {
    act(() => manage.click());
    expect(scope.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    return scope.querySelector<HTMLElement>('[role="dialog"]')!;
  } finally {
    vi.useRealTimers();
  }
}

async function dismissWithEscape(
  dialog: HTMLElement,
  expectedFocus: Element | null,
) {
  await act(async () => {
    dialog.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  await vi.waitFor(() => {
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(expectedFocus);
  });
}

it('returns focus to Add panel when Escape dismisses the terminal manager', async () => {
  renderMenu();
  const dialog = await openManagerFromMenu(document);
  const add = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  )!;
  await dismissWithEscape(dialog, add);
  act(() =>
    add.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
  expect(menu).not.toBeNull();
  await act(async () =>
    menu.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  await vi.waitFor(() => {
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(add);
  });
});

it('offers the terminal manager from an empty panel and restores focus', async () => {
  renderMenu(false, true);
  const manage = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.includes('Manage terminals'),
  )!;
  expect(manage).toBeDefined();
  act(() => manage.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  await dismissWithEscape(dialog, manage);
});

it('restores focus to Add panel when tabs appear while the manager is open', async () => {
  renderMenu(false, true);
  const manage = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.includes('Manage terminals'),
  )!;
  act(() => manage.click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
            {
              id: 'term',
              kind: 'terminal',
              title: 'Shell',
              workspaceCwd: '/workspace',
            },
          ]}
          terminalScope={{ cwd: '/workspace' }}
          workspaceCwd="/workspace"
          activeTabId="term"
          reviewChanges={[]}
          selectedReviewPath={null}
          onCreateTerminal={vi.fn()}
          onRenameTerminal={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await dismissWithEscape(
    dialog,
    container.querySelector('button[aria-label="Add panel"]'),
  );
});

it('returns focus to a connected capacity alert trigger', async () => {
  renderMenu(false);
  const trigger = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Manage from alert',
  )!;
  act(() => trigger.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  await dismissWithEscape(dialog, trigger);
});

it('returns focus to Add panel when the alert trigger is detached before dismiss', async () => {
  renderMenu(false);
  const trigger = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Manage from alert',
  )!;
  act(() => trigger.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  act(() => trigger.parentElement!.remove());
  await dismissWithEscape(
    dialog,
    container.querySelector('button[aria-label="Add panel"]'),
  );
});

function renderShadowPanel() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const mount = document.createElement('div');
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  shadow.append(mount, portalRoot);
  document.body.appendChild(container);
  container.appendChild(host);
  root = createRoot(mount);
  act(() =>
    root.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
          <ArtifactPanel
            artifacts={[]}
            tabs={[
              {
                id: 'term',
                kind: 'terminal',
                title: 'Shell',
                workspaceCwd: '/workspace',
              },
            ]}
            terminalScope={{ cwd: '/workspace' }}
            workspaceCwd="/workspace"
            activeTabId="term"
            reviewChanges={[]}
            selectedReviewPath={null}
            onCreateTerminal={vi.fn()}
            onRenameTerminal={vi.fn()}
            onSelectTab={vi.fn()}
            onCloseTab={vi.fn()}
            onOpenFilePreview={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
  return { shadow, mount };
}

it('keeps focus in the shadow dialog when the Add panel menu finishes closing', async () => {
  const { shadow, mount } = renderShadowPanel();
  const add = mount.querySelector<HTMLButtonElement>(
    '[aria-label="Add panel"]',
  )!;
  act(() => {
    add.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  const dialog = await openManagerFromMenu(shadow);
  expect(dialog.contains(shadow.activeElement)).toBe(true);
});

it('wraps Tab inside a shadow-root dialog and returns focus to the alert trigger', async () => {
  const { shadow, mount } = renderShadowPanel();
  const trigger = Array.from(mount.querySelectorAll('button')).find(
    (button) => button.textContent === 'Manage from alert',
  )!;
  act(() => trigger.click());
  const dialog = shadow.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  const terminalPane = trigger.closest('[role="alert"]')!.parentElement!;
  expect(terminalPane.inert).toBe(true);
  const buttons = Array.from(dialog.querySelectorAll('button'));
  const first = buttons[0]!;
  const last = buttons.at(-1)!;
  expect(first).not.toBe(last);
  for (const button of buttons) {
    Object.defineProperty(button, 'getClientRects', {
      value: () => [button.getBoundingClientRect()],
    });
  }
  act(() => last.focus());
  for (const shiftKey of [false, true]) {
    const tab = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    act(() => {
      shadow.activeElement!.dispatchEvent(tab);
    });
    expect(tab.defaultPrevented).toBe(true);
    expect(shadow.activeElement).toBe(shiftKey ? last : first);
  }
  await act(async () => {
    dialog.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        composed: true,
        cancelable: true,
      }),
    );
  });
  await vi.waitFor(() => {
    expect(shadow.querySelector('[role="dialog"]')).toBeNull();
    expect(terminalPane.inert).toBe(false);
    expect(shadow.activeElement).toBe(trigger);
  });
});

it.each([
  {
    name: 'a foreign-workspace terminal',
    tabs: [
      {
        id: 'term',
        kind: 'terminal' as const,
        title: 'Shell',
        workspaceCwd: '/other',
      },
    ],
    terminalScope: { cwd: '/workspace' },
  },
  {
    name: 'a missing terminal scope',
    tabs: [
      {
        id: 'term',
        kind: 'terminal' as const,
        title: 'Shell',
        workspaceCwd: '/workspace',
      },
    ],
    terminalScope: undefined,
  },
])('omits onManage for $name', ({ tabs, terminalScope }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={tabs}
          terminalScope={terminalScope}
          workspaceCwd="/workspace"
          activeTabId="term"
          reviewChanges={[]}
          selectedReviewPath={null}
          onCreateTerminal={vi.fn()}
          onRenameTerminal={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  expect(
    Array.from(container.querySelectorAll('button')).some(
      (button) => button.textContent === 'Manage from alert',
    ),
  ).toBe(false);
});

it('closes the manager when the scope workspace, session or catalog client changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.appendChild(container);
  root = createRoot(container);
  const client = {} as DaemonClient;
  const otherClient = {} as DaemonClient;
  const panel = (
    cwd: string | undefined,
    catalogClient: DaemonClient,
    sessionId = 'session-1',
  ) => (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            id: 'term',
            kind: 'terminal',
            title: 'Shell',
            workspaceCwd: '/workspace',
          },
        ]}
        terminalScope={
          cwd === undefined
            ? undefined
            : {
                cwd,
                sessionId,
                catalog: {
                  client: catalogClient,
                  saved: () => [],
                  locate: () => {},
                },
              }
        }
        workspaceCwd="/workspace"
        activeTabId="term"
        reviewChanges={[]}
        selectedReviewPath={null}
        onCreateTerminal={vi.fn()}
        onRenameTerminal={vi.fn()}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenFilePreview={vi.fn()}
        onClose={vi.fn()}
      />
    </I18nProvider>
  );
  const alertTrigger = () =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Manage from alert',
    );
  act(() => root.render(panel('/workspace', client)));
  const trigger = alertTrigger()!;
  const pane = trigger.closest('[role="alert"]')!.parentElement!;
  act(() => trigger.click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(pane.inert).toBe(true);
  act(() => root.render(panel('/other', client)));
  await vi.waitFor(() => {
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(alertTrigger());
  });
  expect(pane.inert).toBe(false);
  act(() => alertTrigger()!.click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  act(() => root.render(panel('/other', otherClient)));
  await vi.waitFor(() => {
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(alertTrigger());
  });
  expect(pane.inert).toBe(false);
  act(() => alertTrigger()!.click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(pane.inert).toBe(true);
  act(() => root.render(panel('/other', otherClient, 'session-2')));
  await vi.waitFor(() => {
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(alertTrigger());
  });
  expect(pane.inert).toBe(false);
  act(() => alertTrigger()!.click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  act(() => root.render(panel(undefined, otherClient, 'session-2')));
  await vi.waitFor(() => {
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('button[aria-label="Add panel"]'),
    );
  });
  expect(pane.inert).toBe(false);
});

it('does not reopen the manager on the next Add panel menu close', async () => {
  renderMenu();
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Add panel"]',
  )!;
  const dialog = await openManagerFromMenu(document);
  await dismissWithEscape(dialog, trigger);
  act(() =>
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    ),
  );
  await vi.waitFor(() => {
    expect(document.querySelector('[role="menuitem"]')).not.toBeNull();
  });
  act(() =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  await vi.waitFor(() => {
    expect(document.querySelector('[role="menuitem"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

it('creates a terminal without an open callback or event argument', () => {
  const { create } = renderMenu();
  click('New terminal');
  expect(create).toHaveBeenCalledExactlyOnceWith();
});

it('rejects blank and oversized titles and submits the trimmed title', () => {
  const { rename } = renderMenu();
  click('Rename terminal');
  const input = document.querySelector<HTMLInputElement>(
    '[role="dialog"] input',
  )!;
  expect(input.value).toBe('Shell');
  expect(input.maxLength).toBe(256);
  const save = input.form!.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  )!;
  const change = (value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  for (const invalid of ['   ', 'x'.repeat(257)]) {
    change(invalid);
    expect(save.disabled).toBe(true);
    act(() => {
      input.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(rename).not.toHaveBeenCalled();
  }
  change('  build  ');
  act(() => save.click());
  expect(rename).toHaveBeenCalledExactlyOnceWith('term', 'build');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('cancels without renaming', () => {
  const { rename } = renderMenu();
  click('Rename terminal');
  click('cancel');
  expect(rename).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(
    document.querySelector('button[aria-label="Add panel"]'),
  );
});

it('offers no rename action when the active tab is not a terminal', () => {
  renderMenu({
    tabs: [
      { id: 'term', kind: 'terminal', title: 'Shell' },
      { id: 'files', kind: 'files', title: 'Files', workspaceCwd: '/tmp' },
    ],
    activeTabId: 'files',
  });
  expect(menuLabels()).toContain('New terminal');
  expect(menuLabels()).not.toContain('Rename terminal');
});

it('offers no rename action when the rename handler is omitted', () => {
  renderMenu({ rename: false });
  expect(menuLabels()).toContain('New terminal');
  expect(menuLabels()).not.toContain('Rename terminal');
});

it('keeps the dialog open and reports a refused rename', () => {
  const { rename } = renderMenu();
  rename.mockReturnValue(false);
  click('Rename terminal');
  const input = document.querySelector<HTMLInputElement>(
    '[role="dialog"] input',
  )!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Build');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() =>
    input
      .form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click(),
  );
  expect(rename).toHaveBeenCalledExactlyOnceWith('term', 'Build');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.querySelector('[role="alert"]')?.textContent).toBe(
    'A terminal with this title already exists.',
  );
});
