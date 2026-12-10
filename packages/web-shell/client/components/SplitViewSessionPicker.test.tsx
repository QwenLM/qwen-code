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

    // Workspace filter preserves incoming order (s2 before s3).
    setSearchValue(search, 'beta api');
    const wsMatches = Array.from(
      container!.querySelectorAll('[role="option"] button'),
    ).map((btn) => btn.textContent ?? '');
    expect(wsMatches).toHaveLength(2);
    expect(wsMatches[0]).toContain('Refactor billing');
    expect(wsMatches[1]).toContain('Review billing PR');

    // Branch filter matches s1.
    setSearchValue(search, 'fix/auth');
    const branchMatches = Array.from(
      container!.querySelectorAll('[role="option"] button'),
    );
    expect(branchMatches).toHaveLength(1);
    expect(branchMatches[0]?.textContent).toContain('Fix auth bug');

    // Session ID filter matches s3.
    setSearchValue(search, 's3');
    expect(container!.querySelectorAll('[role="option"] button')).toHaveLength(
      1,
    );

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
    expect(options()[0]?.getAttribute('aria-selected')).toBe('true');
    expect(search.getAttribute('aria-activedescendant')).toBe(
      options()[0]?.getAttribute('id'),
    );

    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(options()[1]?.getAttribute('aria-selected')).toBe('true');
    expect(options()[0]?.getAttribute('aria-selected')).toBe('false');

    // Wrap with ArrowUp back to index 0, then back to index 1.
    act(() => {
      search.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
      );
    });
    expect(options()[0]?.getAttribute('aria-selected')).toBe('true');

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
    const buttons = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="option"] button'),
    );
    // Minimal session s1 (no active prompt / waiting / updatedAt): title only.
    expect(buttons[0]?.textContent?.trim()).toBe('Fix auth bug');
    expect(buttons[0]?.querySelector('[data-picker-status]')).toBeNull();

    // Running session s2 shows running dot + Running + relative time, while
    // keeping its accessible button name scoped to the session title and
    // linking the metadata via aria-describedby.
    expect(buttons[1]?.getAttribute('aria-label')).toBe('Refactor billing');
    const describedById = buttons[1]?.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById!)?.textContent).toContain(
      'Running',
    );
    expect(
      buttons[1]
        ?.querySelector('[data-picker-status]')
        ?.getAttribute('data-picker-status'),
    ).toBe('running');
    expect(buttons[1]?.textContent).toContain('Running');

    // Waiting session s3 shows approval dot + Awaiting input.
    expect(
      buttons[2]
        ?.querySelector('[data-picker-status]')
        ?.getAttribute('data-picker-status'),
    ).toBe('approval');
    expect(buttons[2]?.textContent).toContain('Awaiting input');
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
