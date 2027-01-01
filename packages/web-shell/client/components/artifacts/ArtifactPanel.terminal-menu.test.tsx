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
import { ArtifactPanel, type ArtifactPanelTab } from './ArtifactPanel';

vi.mock('../terminal/TerminalPanel', () => ({ TerminalPanel: () => null }));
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
  options: {
    tabs?: ArtifactPanelTab[];
    activeTabId?: string;
    rename?: boolean;
  } = {},
) {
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
            options.tabs ?? [{ id: 'term', kind: 'terminal', title: 'Shell' }]
          }
          activeTabId={options.activeTabId ?? 'term'}
          reviewChanges={[]}
          selectedReviewPath={null}
          onCreateTerminal={create}
          onRenameTerminal={options.rename === false ? undefined : rename}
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
  )!;
  trigger.focus();
  act(() => {
    trigger.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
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
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(
    'A terminal with this title already exists.',
  );
});
