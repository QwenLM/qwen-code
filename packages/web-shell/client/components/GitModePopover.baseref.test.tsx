// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { GitModePopover, type SessionGitIntent } from './GitModePopover';

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('GitModePopover worktree baseRef and branch options', () => {
  let container: HTMLDivElement;
  let root: Root;
  const onIntentChange = vi.fn();

  beforeEach(() => {
    onIntentChange.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(
    intent: SessionGitIntent,
    language: 'en' | 'zh-CN' = 'en',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
          <GitModePopover
            branch="main"
            compact={false}
            showDetails
            intent={intent}
            onIntentChange={onIntentChange}
            worktreeRoot=".qwen/worktrees"
          />
        </I18nProvider>,
      );
    });
  }

  async function openPopover() {
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    );
    expect(chip).not.toBeNull();
    await act(async () => chip!.click());
  }

  function option(label: string): HTMLButtonElement {
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ).find((candidate) => candidate.textContent?.startsWith(label));
    expect(button).toBeDefined();
    return button!;
  }

  function worktreeOptions(): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      '[data-testid="git-mode-worktree-options"]',
    );
  }

  function baseRefInput(): HTMLInputElement {
    return document.querySelector<HTMLInputElement>(
      '[data-testid="git-mode-worktree-base-ref-input"]',
    )!;
  }

  function branchInput(): HTMLInputElement {
    return document.querySelector<HTMLInputElement>(
      '[data-testid="git-mode-worktree-branch-input"]',
    )!;
  }

  function confirmWorktree(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-confirm-worktree"]',
    );
  }

  it('shows the compact optional inputs only while worktree mode is selected', async () => {
    await render({ mode: 'current' });
    await openPopover();
    expect(worktreeOptions()).toBeNull();
    expect(confirmWorktree()).toBeNull();

    await act(async () => option('Worktree').click());
    expect(worktreeOptions()).not.toBeNull();
    expect(baseRefInput().placeholder).toBe('origin/main');
    expect(confirmWorktree()).not.toBeNull();

    await act(async () => option('New branch').click());
    expect(worktreeOptions()).toBeNull();
    expect(confirmWorktree()).toBeNull();
  });

  it('previews and forwards baseRef and branch on confirm', async () => {
    await render({ mode: 'current' });
    await openPopover();
    await act(async () => option('Worktree').click());

    await act(async () => {
      setInputValue(baseRefInput(), 'origin/main');
      setInputValue(branchInput(), 'feat/from-main');
    });
    expect(document.body.textContent).toContain(
      '$ git worktree add -b feat/from-main .qwen/worktrees/<slug> origin/main',
    );

    await act(async () => confirmWorktree()!.click());
    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
      baseRef: 'origin/main',
      branch: 'feat/from-main',
    });
    expect(
      document.querySelector('[data-slot="popover-content"]')?.isConnected ??
        false,
    ).toBe(false);
  });

  it('keeps the detached preview when optional inputs are empty and forwards only baseRef when set', async () => {
    await render({ mode: 'current' });
    await openPopover();
    await act(async () => option('Worktree').click());
    expect(document.body.textContent).toContain(
      '$ git worktree add --detach .qwen/worktrees/<slug>',
    );

    await act(async () => setInputValue(baseRefInput(), 'main'));
    expect(document.body.textContent).toContain(
      '$ git worktree add --detach .qwen/worktrees/<slug> main',
    );
    await act(async () => confirmWorktree()!.click());
    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
      baseRef: 'main',
    });
  });

  it('validates the optional branch name and disables confirm when invalid', async () => {
    await render({ mode: 'current' });
    await openPopover();
    await act(async () => option('Worktree').click());

    await act(async () => setInputValue(branchInput(), 'bad branch'));
    expect(confirmWorktree()!.disabled).toBe(true);
    expect(document.body.textContent).toContain('Invalid branch name');
    await act(async () => confirmWorktree()!.click());
    expect(onIntentChange).not.toHaveBeenCalled();

    await act(async () => setInputValue(branchInput(), 'feat/valid'));
    expect(confirmWorktree()!.disabled).toBe(false);
  });

  it('restores baseRef and branch values when reopened on a worktree intent', async () => {
    await render({
      mode: 'worktree',
      baseRef: 'origin/main',
      branch: 'feat/restored',
    });
    await openPopover();

    expect(baseRefInput().value).toBe('origin/main');
    expect(branchInput().value).toBe('feat/restored');
    expect(document.body.textContent).toContain(
      '$ git worktree add -b feat/restored .qwen/worktrees/<slug> origin/main',
    );
  });

  it('renders the worktree option copy in zh-CN', async () => {
    await render({ mode: 'worktree' }, 'zh-CN');
    await openPopover();
    expect(document.body.textContent).toContain('基准引用');
    expect(document.body.textContent).toContain('创建工作树');
  });
});
