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
import { ArtifactPanel } from './ArtifactPanel';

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

function renderMenu(openMenu = true, empty = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const create = vi.fn();
  const rename = vi.fn();
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={
            empty
              ? []
              : [
                  {
                    id: 'term',
                    kind: 'terminal',
                    title: 'Shell',
                    workspaceCwd: '/workspace',
                  },
                ]
          }
          terminalScope={{ cwd: '/workspace' }}
          workspaceCwd="/workspace"
          activeTabId={empty ? null : 'term'}
          reviewChanges={[]}
          selectedReviewPath={null}
          onCreateTerminal={create}
          onRenameTerminal={rename}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  if (openMenu) {
    act(() => {
      container
        .querySelector('button[aria-label="Add panel"]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
    });
  }
  return { create, rename };
}

function click(label: string) {
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"], button'),
  ).find((element) => element.textContent === label);
  act(() => item!.click());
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
  click('Manage terminals');
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  await dismissWithEscape(
    dialog,
    container.querySelector('button[aria-label="Add panel"]'),
  );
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

it('keeps focus on the alert trigger inside a shadow-root portal', async () => {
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
  const trigger = Array.from(mount.querySelectorAll('button')).find(
    (button) => button.textContent === 'Manage from alert',
  )!;
  act(() => trigger.click());
  const dialog = shadow.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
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
});
