/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { MoveSessionDialog } from './MoveSessionDialog';

const TARGETS = [
  { cwd: '/home/dev/qwen-code-x1', label: 'qwen-code-x1' },
  { cwd: '/home/dev/qwen-code-review', label: 'qwen-code-review' },
  { cwd: '/home/dev/fastjson2', label: 'fastjson2' },
];

describe('MoveSessionDialog', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('filters target workspaces by label and path and shows empty state when none match', () => {
    const onSubmit = vi.fn();
    act(() => {
      root.render(
        <I18nProvider locale="en">
          <MoveSessionDialog
            targets={TARGETS}
            busy={false}
            onSubmit={onSubmit}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const input = document.querySelector<HTMLInputElement>(
      '[data-web-shell-move-session-search]',
    );
    expect(input).not.toBeNull();

    const setInputValue = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      act(() => {
        setter?.call(input!, value);
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    setInputValue('review');
    const buttons = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
    ].filter((btn) => btn.textContent?.includes('/home/dev/'));
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.textContent).toContain('qwen-code-review');

    act(() => buttons[0]?.click());
    expect(onSubmit).toHaveBeenCalledWith('/home/dev/qwen-code-review');

    setInputValue('no-such-workspace');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'No matching workspaces',
    );
  });

  it('renders bulk title, skipped notice, and worktree guidance when provided', () => {
    act(() => {
      root.render(
        <I18nProvider locale="en">
          <MoveSessionDialog
            targets={TARGETS}
            busy={false}
            sessionCount={3}
            skippedCount={1}
            hasWorktreeSession
            onSubmit={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const dialogText = document.querySelector('[role="dialog"]')?.textContent;
    expect(dialogText).toContain('Move 3 sessions to workspace…');
    expect(dialogText).toContain(
      '1 selected session is running or cannot be moved and will be skipped.',
    );
    expect(dialogText).toContain(
      'Worktree sessions move their branch and local changes',
    );
  });
});
