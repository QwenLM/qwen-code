// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  SplitViewSessionPicker,
  type SplitViewSessionPickerProps,
} from './SplitViewSessionPicker';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderPicker(
  overrides: Partial<SplitViewSessionPickerProps> = {},
  ref?: React.Ref<HTMLDivElement>,
) {
  if (root) {
    act(() => root!.unmount());
    container?.remove();
    root = null;
    container = null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const defaultSessions: DaemonSessionSummary[] = [
    {
      sessionId: 's1',
      workspaceCwd: '/ws/alpha',
      displayName: 'Fix auth bug',
      branch: { name: 'fix/auth' },
    },
    {
      sessionId: 's2',
      workspaceCwd: '/ws/beta',
      displayName: 'Refactor billing',
      hasActivePrompt: true,
      updatedAt: new Date(Date.now() - 120_000).toISOString(),
    },
    {
      sessionId: 's3',
      workspaceCwd: '/ws/beta',
      displayName: 'Review billing PR',
      isWaitingForPermission: true,
      updatedAt: new Date(Date.now() - 30_000).toISOString(),
    },
  ];
  const props: SplitViewSessionPickerProps = {
    open: true,
    onOpenChange: vi.fn(),
    disabled: false,
    sessions: defaultSessions,
    showWorkspaceTag: true,
    workspaceLabelFor: (cwd) =>
      cwd === '/ws/alpha' ? 'Alpha App' : cwd === '/ws/beta' ? 'Beta API' : cwd,
    titleFor: (s) => s.displayName ?? s.sessionId,
    onSelectSession: vi.fn(),
    ...overrides,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SplitViewSessionPicker ref={ref} {...props} />
      </I18nProvider>,
    );
  });
  return props;
}

function setSearchValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('SplitViewSessionPicker', () => {
  it('forwards refs to the wrapper element for React 18/19 compatibility', () => {
    const ref = React.createRef<HTMLDivElement>();
    renderPicker({}, ref);
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
    expect(ref.current?.contains(container!.querySelector('button'))).toBe(
      true,
    );
  });

  it('filters by title, workspace label, git branch, and session ID while preserving order', () => {
    renderPicker();
    const search = container!.querySelector<HTMLInputElement>(
      '[data-testid="split-picker-search"]',
    )!;
    expect(search.getAttribute('role')).toBe('combobox');
    expect(search.getAttribute('aria-expanded')).toBe('true');

    // Workspace filter preserves incoming order (s2 before s3).
    setSearchValue(search, 'beta api');
    const wsMatches = Array.from(
      container!.querySelectorAll('[role="option"]'),
    ).map((row) => row.textContent ?? '');
    expect(wsMatches).toHaveLength(2);
    expect(wsMatches[0]).toContain('Refactor billing');
    expect(wsMatches[1]).toContain('Review billing PR');

    // Branch filter matches s1.
    setSearchValue(search, 'fix/auth');
    const branchMatches = Array.from(
      container!.querySelectorAll('[role="option"]'),
    );
    expect(branchMatches).toHaveLength(1);
    expect(branchMatches[0]?.textContent).toContain('Fix auth bug');

    // Session ID filter matches s3.
    setSearchValue(search, 's3');
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(1);

    // No match displays dedicated empty state instead of "No other sessions".
    setSearchValue(search, 'nonexistent-query');
    expect(container!.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(container!.querySelector('[role="listbox"]')?.textContent).toContain(
      'No matching sessions',
    );
  });

  it('supports ArrowDown/ArrowUp/Enter keyboard navigation without resetting on active search', () => {
    const onSelectSession = vi.fn();
    const onOpenChange = vi.fn();
    renderPicker({ onSelectSession, onOpenChange });
    const search = container!.querySelector<HTMLInputElement>(
      '[data-testid="split-picker-search"]',
    )!;

    // Reflexive Enter on an empty search with no highlight does not add a session.
    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(onSelectSession).not.toHaveBeenCalled();

    // Filter to 2 billing sessions: top match (index 0) auto-highlights,
    // ArrowDown advances to index 1 without snapping back to 0, Enter confirms.
    setSearchValue(search, 'billing');
    const options = () => container!.querySelectorAll('[role="option"]');
    const activeRow = () =>
      document.getElementById(
        search.getAttribute('aria-activedescendant') ?? '',
      );
    expect(search.getAttribute('aria-activedescendant')).toBe(
      options()[0]?.getAttribute('id'),
    );

    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(activeRow()).toBe(options()[1]);

    // Wrap with ArrowUp back to index 0, then back to index 1.
    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
      );
    });
    expect(activeRow()).toBe(options()[0]);

    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(onSelectSession).toHaveBeenCalledExactlyOnceWith('s3');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    // Selecting unmounts the focused search input, so focus must land back on
    // the trigger — otherwise the next Tab restarts at the top of the shell.
    expect(document.activeElement).toBe(
      container!.querySelector('button[aria-haspopup="listbox"]'),
    );
  });

  it('leaves modified arrow combos to the search input instead of moving the highlight', () => {
    const onSelectSession = vi.fn();
    renderPicker({ onSelectSession });
    const search = container!.querySelector<HTMLInputElement>(
      '[data-testid="split-picker-search"]',
    )!;
    setSearchValue(search, 'billing');
    const pinned = search.getAttribute('aria-activedescendant');
    expect(pinned).toBeTruthy();

    // Shift+ArrowDown extends the text selection; Cmd+ArrowDown moves the caret
    // to the end on macOS. Neither may drive list navigation.
    for (const init of [
      { key: 'ArrowDown', shiftKey: true },
      { key: 'ArrowUp', shiftKey: true },
      { key: 'ArrowDown', metaKey: true },
      { key: 'ArrowDown', ctrlKey: true },
      { key: 'ArrowDown', altKey: true },
    ]) {
      const event = new KeyboardEvent('keydown', {
        ...init,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        search.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(search.getAttribute('aria-activedescendant')).toBe(pinned);
    }
    expect(onSelectSession).not.toHaveBeenCalled();

    // The closed trigger has the same contract for modified combos.
    const onOpenChange = vi.fn();
    renderPicker({ open: false, onOpenChange });
    const trigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;
    const modified = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      trigger.dispatchEvent(modified);
    });
    expect(modified.defaultPrevented).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('conveys the roving cursor without marking rows as selected, and keeps one highlight source', () => {
    renderPicker();
    const search = container!.querySelector<HTMLInputElement>(
      '[data-testid="split-picker-search"]',
    )!;
    const options = () =>
      Array.from(container!.querySelectorAll<HTMLElement>('[role="option"]'));

    // No persisted choice exists in this picker, so no row may announce as
    // selected while the user merely arrows through the list.
    for (const row of options()) {
      expect(row.hasAttribute('aria-selected')).toBe(false);
    }
    expect(
      container!.querySelectorAll('[role="option"] button, [role="option"] a'),
    ).toHaveLength(0);

    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    const activeClass = options().filter((row) =>
      Array.from(row.classList).some((name) =>
        name.includes('pickerItemActive'),
      ),
    );
    expect(activeClass).toHaveLength(1);
    expect(activeClass[0]?.id).toBe(
      search.getAttribute('aria-activedescendant'),
    );
    for (const row of options()) {
      expect(row.hasAttribute('aria-selected')).toBe(false);
    }
  });

  it('closes on Escape and restores focus to the trigger button while respecting IME composition', () => {
    const onOpenChange = vi.fn();
    renderPicker({ onOpenChange });
    const search = container!.querySelector<HTMLInputElement>(
      '[data-testid="split-picker-search"]',
    )!;
    const trigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;
    expect(document.activeElement).toBe(search);

    // IME Escape is ignored.
    const composingEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEsc, 'isComposing', { value: true });
    act(() => {
      search.dispatchEvent(composingEsc);
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    // Real Escape closes and returns focus to trigger.
    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(document.activeElement).toBe(trigger);
  });

  it('renders status dots and recency subtext only when metadata is present', () => {
    renderPicker({ showWorkspaceTag: false });
    const rows = Array.from(
      container!.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    // Minimal session s1 (no active prompt / waiting / updatedAt): title only.
    expect(rows[0]?.textContent?.trim()).toBe('Fix auth bug');
    expect(rows[0]?.querySelector('[data-picker-status]')).toBeNull();

    // Running session s2 shows running dot + Running + relative time. The
    // label/description must sit on the option row itself, because that is the
    // element aria-activedescendant points at — an inner button would never be
    // announced.
    expect(rows[1]?.getAttribute('aria-label')).toBe('Refactor billing');
    const describedById = rows[1]?.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById!)?.textContent).toContain(
      'Running',
    );
    expect(
      rows[1]
        ?.querySelector('[data-picker-status]')
        ?.getAttribute('data-picker-status'),
    ).toBe('running');
    expect(rows[1]?.textContent).toContain('Running');

    // Waiting session s3 shows approval dot + Awaiting input.
    expect(
      rows[2]
        ?.querySelector('[data-picker-status]')
        ?.getAttribute('data-picker-status'),
    ).toBe('approval');
    expect(rows[2]?.textContent).toContain('Awaiting input');

    // The description resolves from the row the cursor names, end to end.
    // Two ArrowDown presses move from -1 -> index 0 (s1) -> index 1 (s2).
    const search = container!.querySelector<HTMLInputElement>(
      '[data-testid="split-picker-search"]',
    )!;
    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    const cursorRow = document.getElementById(
      search.getAttribute('aria-activedescendant') ?? '',
    );
    expect(cursorRow).toBe(rows[1]);
    expect(
      document.getElementById(cursorRow!.getAttribute('aria-describedby') ?? '')
        ?.textContent,
    ).toContain('Running');
  });

  it('closes when focus leaves the picker so Split View chords are not left gated', () => {
    const onOpenChange = vi.fn();
    renderPicker({ onOpenChange });
    const search = container!.querySelector<HTMLInputElement>(
      '[data-testid="split-picker-search"]',
    )!;
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    try {
      // Focus moving between the trigger and the search input stays inside.
      act(() => {
        search.dispatchEvent(
          new FocusEvent('focusout', {
            bubbles: true,
            relatedTarget: container!.querySelector(
              'button[aria-haspopup="listbox"]',
            ),
          }),
        );
      });
      expect(onOpenChange).not.toHaveBeenCalled();

      // Pressing a non-focusable option row blurs the input with a null
      // relatedTarget. Closing on that would unmount the row before its click
      // lands, so it must NOT close (the outside-mousedown path covers exits).
      act(() => {
        search.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
        );
      });
      expect(onOpenChange).not.toHaveBeenCalled();

      // Real browsers can retarget that blur to the nearest focusable ANCESTOR
      // outside the popover. While the pointer is pressed inside, that must not
      // close either, or the row unmounts and the click retargets to an ancestor.
      const row = container!.querySelector('[role="option"]')!;
      act(() => {
        row.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, composed: true }),
        );
      });
      act(() => {
        search.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: outside }),
        );
      });
      expect(onOpenChange).not.toHaveBeenCalled();
      act(() => {
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });

      // Tab out of the popover: rows are not focusable, so focus lands outside
      // and the parent must learn the picker closed (it gates every chord).
      act(() => {
        search.dispatchEvent(
          new FocusEvent('focusout', { bubbles: true, relatedTarget: outside }),
        );
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      outside.remove();
    }
  });

  it('opens on ArrowDown from the closed trigger button', () => {
    const onOpenChange = vi.fn();
    renderPicker({ open: false, onOpenChange });
    const trigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;
    act(() => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it('keeps the picker open on inside clicks and restores focus on Escape inside a ShadowRoot', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const mount = document.createElement('div');
    shadow.appendChild(mount);
    const shadowRoot = createRoot(mount);
    const onOpenChange = vi.fn();

    try {
      act(() => {
        shadowRoot.render(
          <I18nProvider language="en">
            <SplitViewSessionPicker
              open={true}
              onOpenChange={onOpenChange}
              disabled={false}
              sessions={[
                {
                  sessionId: 's1',
                  workspaceCwd: '/w',
                  displayName: 'Shadow One',
                },
              ]}
              showWorkspaceTag={false}
              workspaceLabelFor={() => undefined}
              titleFor={(s) => s.displayName ?? s.sessionId}
              onSelectSession={vi.fn()}
            />
          </I18nProvider>,
        );
      });

      const search = mount.querySelector<HTMLInputElement>(
        '[data-testid="split-picker-search"]',
      )!;
      const trigger = mount.querySelector<HTMLButtonElement>(
        'button[aria-haspopup="listbox"]',
      )!;
      expect(shadow.activeElement).toBe(search);

      // Inside mousedown retargets event.target to the shadow host at document,
      // so composedPath must keep the picker open.
      act(() => {
        search.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, composed: true }),
        );
      });
      expect(onOpenChange).not.toHaveBeenCalled();

      // Escape returns focus to trigger inside the same ShadowRoot.
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(shadow.activeElement).toBe(trigger);
    } finally {
      act(() => shadowRoot.unmount());
      host.remove();
    }
  });
});
