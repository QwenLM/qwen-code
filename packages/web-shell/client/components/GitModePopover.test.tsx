// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import postcss from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  MODEL_SHEET_QUERY,
  TOUCH_COMPOSER_QUERY,
} from '../hooks/useIsTouchComposer';
import chatStyles from './ChatEditor.module.css';
import {
  GitModePopover,
  type SessionGitIntent,
  validateBranchName,
} from './GitModePopover';
import popoverStyles from './GitModePopover.module.css';

function compileComponentStyles(): string {
  const sources: Array<{ file: string; styles: Record<string, string> }> = [
    { file: './ChatEditor.module.css', styles: chatStyles },
    { file: './GitModePopover.module.css', styles: popoverStyles },
  ];
  return sources
    .map(({ file, styles }) => {
      const root = postcss.parse(
        readFileSync(resolve(__dirname, file), 'utf8'),
      );
      root.walkAtRules((atRule) => {
        atRule.remove();
      });
      root.walkRules((rule) => {
        rule.selector = rule.selector.replace(
          /\.([A-Za-z_][A-Za-z0-9_-]*)/g,
          (_, name: string) => `.${styles[name] ?? name}`,
        );
      });
      return root.toString();
    })
    .join('\n');
}

describe('GitModePopover worktree selection', () => {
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
    status?: DaemonWorkspaceGitStatus,
    compact = false,
    showDetails = true,
    worktreeRoot?: string,
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover
            branch="main"
            status={status}
            compact={compact}
            showDetails={showDetails}
            intent={intent}
            onIntentChange={onIntentChange}
            worktreeRoot={worktreeRoot}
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

  function worktreeOption() {
    const option = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ).find((button) => button.textContent?.startsWith('Worktree'));
    expect(option).toBeDefined();
    return option!;
  }

  it('selects worktree, previews, and confirms creation', async () => {
    await render({ mode: 'current' });
    await openPopover();
    await act(async () => worktreeOption().click());

    expect(worktreeOption().getAttribute('aria-checked')).toBe('true');
    expect(onIntentChange).not.toHaveBeenCalled();
    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-confirm-worktree"]',
    );
    expect(confirm).not.toBeNull();
    await act(async () => confirm!.click());
    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
  });

  it('displays the configured custom worktreeRoot in the command preview', async () => {
    await render({ mode: 'worktree' }, undefined, false, true, '.worktrees');
    await openPopover();

    expect(document.body.textContent).toContain(
      '$ git worktree add --detach .worktrees/<slug>',
    );
  });

  it('shell-quotes custom worktreeRoot containing metacharacters or spaces in the preview (R2-24)', async () => {
    await render(
      { mode: 'worktree' },
      undefined,
      false,
      true,
      "x; curl evil.example 'quoted'",
    );
    await openPopover();

    expect(document.body.textContent).toContain(
      "$ git worktree add --detach 'x; curl evil.example '\\''quoted'\\''/<slug>'",
    );
  });

  it('restores the checked worktree option and command when reopened', async () => {
    await render({ mode: 'current' });
    await openPopover();
    await act(async () => worktreeOption().click());
    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-confirm-worktree"]',
    );
    await act(async () => confirm!.click());
    await render({ mode: 'worktree' });
    await openPopover();

    expect(worktreeOption().getAttribute('aria-checked')).toBe('true');
    expect(worktreeOption().textContent).toContain('✓');
    expect(
      document.querySelector('[data-slot="popover-content"]')?.textContent,
    ).toContain('$ git worktree add --detach .qwen/worktrees/<slug>');
    expect(
      document.querySelector('[data-testid="git-mode-confirm-worktree"]'),
    ).not.toBeNull();
    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
    });
  });

  it('keeps compact status visible without changing intent actions', async () => {
    await render(
      { mode: 'current' },
      {
        v: 2,
        workspaceCwd: '/tmp/test-project',
        branch: 'main',
        conflicted: 1,
      },
      true,
    );
    const chip = container.querySelector('[data-testid="git-mode-chip"]');
    expect(chip?.getAttribute('aria-label')).toMatch(/^Git mode: main — /);
    expect(container.querySelector('[data-tone="error"]')).not.toBeNull();
    await openPopover();
    await act(async () => worktreeOption().click());
    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-confirm-worktree"]',
    );
    await act(async () => confirm!.click());
    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
    });
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();

    await render({ mode: 'current' });
    expect(container.querySelector('[data-tone]')).toBeNull();
  });

  it('computes visible compact severity dots and hides label/chevron across status tones', async () => {
    const style = document.createElement('style');
    style.textContent = compileComponentStyles();
    document.head.appendChild(style);
    try {
      const cases = [
        {
          status: {
            v: 2 as const,
            workspaceCwd: '/tmp/test-project',
            branch: 'main',
            conflicted: 1,
          },
          expectedTone: 'error',
        },
        {
          status: {
            v: 2 as const,
            workspaceCwd: '/tmp/test-project',
            branch: 'main',
            operation: 'rebase' as const,
          },
          expectedTone: 'warning',
        },
        {
          status: {
            v: 2 as const,
            workspaceCwd: '/tmp/test-project',
            branch: null,
            detached: true,
          },
          expectedTone: 'warning',
        },
        {
          status: {
            v: 2 as const,
            workspaceCwd: '/tmp/test-project',
            branch: 'main',
            staged: 1,
          },
          expectedTone: 'accent',
        },
      ];

      for (const { status, expectedTone } of cases) {
        await render({ mode: 'current' }, status, true);
        const dot = container.querySelector('[data-tone]');
        expect(dot?.getAttribute('data-tone')).toBe(expectedTone);
        expect(getComputedStyle(dot!).display).toBe('block');

        const label = container.querySelector(`.${chatStyles.gitBranchText}`);
        const chevron = container.querySelector(`.${popoverStyles.chevron}`);
        expect(label).not.toBeNull();
        expect(chevron).not.toBeNull();
        expect(getComputedStyle(label!).display).toBe('none');
        expect(getComputedStyle(chevron!).display).toBe('none');
      }

      await render({ mode: 'current' }, cases[0].status, false);
      const expandedDot = container.querySelector('[data-tone]');
      expect(expandedDot).not.toBeNull();
      expect(getComputedStyle(expandedDot!).display).toBe('none');

      await render(
        { mode: 'current' },
        {
          v: 2,
          workspaceCwd: '/tmp/test-project',
          branch: 'main',
          computedAt: 1,
        },
        true,
      );
      expect(container.querySelector('[data-tone]')).toBeNull();

      await render(
        { mode: 'current' },
        {
          v: 2,
          workspaceCwd: '/tmp/test-project',
          branch: 'main',
          operation: 'rebase',
          conflicted: 2,
        },
        false,
        false,
      );
      const mediumDot = container.querySelector('[data-tone]');
      const mediumLabel = container.querySelector(
        `.${chatStyles.gitBranchText}`,
      );
      const mediumChevron = container.querySelector(
        `.${popoverStyles.chevron}`,
      );
      const mediumIndicators = container.querySelector(
        `.${chatStyles.gitBranchIndicators}`,
      );
      expect(mediumDot?.getAttribute('data-tone')).toBe('error');
      expect(getComputedStyle(mediumDot!).display).toBe('block');
      expect(getComputedStyle(mediumLabel!).display).not.toBe('none');
      expect(getComputedStyle(mediumChevron!).display).not.toBe('none');
      expect(mediumIndicators).toBeNull();
    } finally {
      style.remove();
    }
  });
});

// Shared test vectors — the same inputs are asserted on the server side
// in packages/cli/src/serve/server.test.ts (POST /session branch validation).
// If either predicate drifts, these tests catch it.
describe('validateBranchName', () => {
  it.each([
    'feat/../x',
    'feat//x',
    'feat@{1}',
    'feat.lock',
    '.hidden',
    '-feat',
    'HEAD',
    'feature.git',
    '',
  ])('rejects %s', (name) => {
    expect(validateBranchName(name)).toBe(false);
  });

  it.each(['feat/x', 'fix/bug-123', 'my-branch', 'release/v1.0.0', 'a'])(
    'accepts %s',
    (name) => {
      expect(validateBranchName(name)).toBe(true);
    },
  );

  it('rejects names exceeding the byte-length caps', () => {
    // Mirrors the server-side caps (200 bytes per `/`-separated component,
    // 1000 bytes total). Counted in UTF-8 bytes, so CJK chars (3 bytes each)
    // trip the component cap at ~86 chars.
    expect(validateBranchName('a'.repeat(201))).toBe(false);
    expect(validateBranchName(`feat/${'a'.repeat(201)}`)).toBe(false);
    expect(validateBranchName('a'.repeat(1001))).toBe(false);
    expect(validateBranchName('功'.repeat(86))).toBe(false);
  });

  it('accepts a name at the byte-length boundary', () => {
    expect(validateBranchName('a'.repeat(200))).toBe(true);
  });
});

describe('GitModePopover mobile bottom sheet and branch input attributes', () => {
  const originalMatchMedia = window.matchMedia;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    window.matchMedia = originalMatchMedia;
    await act(async () => root.unmount());
    container.remove();
  });

  function stubMedia(match: (query: string) => boolean) {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: match(query),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  }

  // Exact strings, not substrings: a substring stub answers true for both the
  // sheet query and the touch query, so swapping one for the other in the
  // component would go unnoticed.
  function mockMobileSheetMedia() {
    stubMedia(
      (query) => query === MODEL_SHEET_QUERY || query === TOUCH_COMPOSER_QUERY,
    );
  }

  /** Narrow window, fine pointer: the sheet surface without a touch device. */
  function mockWidthOnlyMedia() {
    stubMedia((query) => query === MODEL_SHEET_QUERY);
  }

  it('opens as a bottom sheet on mobile, disables iOS autocapitalize/autocorrect on branch input, and confirms', async () => {
    mockMobileSheetMedia();
    const onIntentChange = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover
            branch="main"
            intent={{ mode: 'current' }}
            onIntentChange={onIntentChange}
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="git-mode-chip"]')!
        .click();
    });
    const sheet = document.querySelector<HTMLElement>(
      '[data-web-shell-git-mode-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet!.style.touchAction).toBe('pan-y');
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    // Opening the sheet must move focus into it, onto a non-editable body.
    expect(sheet!.contains(document.activeElement)).toBe(true);
    expect((document.activeElement as HTMLElement).tagName).not.toBe('INPUT');

    const newBranchOption = Array.from(
      sheet!.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ).find((button) => button.textContent?.includes('New branch'))!;
    await act(async () => newBranchOption.click());

    const input = sheet!.querySelector<HTMLInputElement>(
      '[data-testid="git-mode-branch-input"]',
    )!;
    expect(input).not.toBeNull();
    // Coarse pointers must not auto-focus the branch input when revealing it.
    expect(document.activeElement).not.toBe(input);
    expect(input.getAttribute('autocapitalize')).toBe('none');
    expect(input.getAttribute('autocorrect')).toBe('off');
    expect(input.getAttribute('spellcheck')).toBe('false');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.getAttribute('enterkeyhint')).toBe('done');

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'feat/mobile-sheet');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const confirm = sheet!.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-confirm-branch"]',
    )!;
    expect(confirm.disabled).toBe(false);
    await act(async () => confirm.click());

    expect(onIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'branch',
      name: 'feat/mobile-sheet',
    });
    expect(
      document.querySelector('[data-web-shell-git-mode-sheet]'),
    ).toBeNull();
  });

  it('focuses the branch input in a narrow fine-pointer window', async () => {
    mockWidthOnlyMedia();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover branch="main" intent={{ mode: 'current' }} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="git-mode-chip"]')!
        .click();
    });
    const sheet = document.querySelector('[data-web-shell-git-mode-sheet]')!;
    expect(sheet).not.toBeNull();
    await act(async () => {
      Array.from(sheet.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
        .find((button) => button.textContent?.includes('New branch'))!
        .click();
    });
    const input = sheet.querySelector<HTMLInputElement>(
      '[data-testid="git-mode-branch-input"]',
    )!;
    // The surface is chosen by width; suppressing the keyboard is a pointer
    // concern, so a narrow mouse-driven window still gets the field focused.
    expect(document.activeElement).toBe(input);
  });

  it('keeps focus on the auto-focused branch input when reopening a branch intent in a narrow fine-pointer window', async () => {
    mockWidthOnlyMedia();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover
            branch="main"
            intent={{ mode: 'branch', name: 'feat/existing' }}
            onIntentChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="git-mode-chip"]')!
        .click();
      await Promise.resolve();
    });
    const sheet = document.querySelector('[data-web-shell-git-mode-sheet]')!;
    expect(sheet).not.toBeNull();
    const input = sheet.querySelector<HTMLInputElement>(
      '[data-testid="git-mode-branch-input"]',
    )!;
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('keeps the trigger tooltip closed after dismissing the sheet until the trigger blurs or re-hovers', async () => {
    mockMobileSheetMedia();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover
            branch="main"
            intent={{ mode: 'current' }}
            onIntentChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    )!;
    await act(async () => chip.click());
    expect(
      document.querySelector('[data-web-shell-git-mode-sheet]'),
    ).not.toBeNull();

    // Dismiss via Done: focus returns to the chip without pointerleave/blur,
    // so only the tooltip suppression latch prevents focus-open flashing.
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-git-mode-sheet-done]',
        )!
        .click();
    });
    expect(
      document.querySelector('[data-web-shell-git-mode-sheet]'),
    ).toBeNull();
    await act(async () => {
      chip.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('guards the git clear button touch-down mousedown while leaving mouse presses alone', () => {
    mockMobileSheetMedia();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover
            branch="main"
            intent={{ mode: 'worktree' }}
            onIntentChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const clearBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-clear"]',
    )!;
    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn.dispatchEvent(new Event('touchstart', { bubbles: true }));
    });
    const touchMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      clearBtn.dispatchEvent(touchMouseDown);
    });
    expect(touchMouseDown.defaultPrevented).toBe(true);

    act(() => {
      const mousePointer = new MouseEvent('pointerdown', { bubbles: true });
      Object.defineProperty(mousePointer, 'pointerType', { value: 'mouse' });
      clearBtn.dispatchEvent(mousePointer);
    });
    const realMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      clearBtn.dispatchEvent(realMouseDown);
    });
    expect(realMouseDown.defaultPrevented).toBe(false);
  });

  it('keeps the sheet and the typed branch name through an IME-cancelling Escape', async () => {
    mockMobileSheetMedia();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover branch="main" intent={{ mode: 'current' }} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="git-mode-chip"]')!
        .click();
    });
    const sheet = document.querySelector('[data-web-shell-git-mode-sheet]')!;
    await act(async () => {
      Array.from(sheet.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
        .find((button) => button.textContent?.includes('New branch'))!
        .click();
    });
    const input = sheet.querySelector<HTMLInputElement>(
      '[data-testid="git-mode-branch-input"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'feat/ime-draft');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(escape, 'isComposing', { value: true });
      input.dispatchEvent(escape);
    });
    const stillOpen = document.querySelector('[data-web-shell-git-mode-sheet]');
    expect(stillOpen).not.toBeNull();
    expect(
      stillOpen!.querySelector<HTMLInputElement>(
        '[data-testid="git-mode-branch-input"]',
      )!.value,
    ).toBe('feat/ime-draft');
  });

  it('guards the git chip touch-down mousedown and leaves mouse presses alone', () => {
    mockMobileSheetMedia();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitModePopover branch="main" intent={{ mode: 'current' }} />
        </I18nProvider>,
      );
    });
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    )!;
    act(() => {
      chip.dispatchEvent(new Event('touchstart', { bubbles: true }));
    });
    const touchMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      chip.dispatchEvent(touchMouseDown);
    });
    expect(touchMouseDown.defaultPrevented).toBe(true);

    act(() => {
      const mousePointer = new MouseEvent('pointerdown', { bubbles: true });
      Object.defineProperty(mousePointer, 'pointerType', { value: 'mouse' });
      chip.dispatchEvent(mousePointer);
    });
    const realMouseDown = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      chip.dispatchEvent(realMouseDown);
    });
    expect(realMouseDown.defaultPrevented).toBe(false);
  });

  it('gates mobile sheet 44px touch sizing behind the coarse-pointer media query and bounds desktop popover scrolling', () => {
    const cssRoot = postcss.parse(
      readFileSync(resolve(__dirname, './GitModePopover.module.css'), 'utf8'),
    );
    let popoverMaxHeight = '';
    let popoverHasOverflowY = false;
    let sheetOptionFloor = false;
    const sheetSizingAts: string[] = [];
    cssRoot.walkRules((rule) => {
      if (rule.selector === '.popover') {
        rule.walkDecls((decl) => {
          if (decl.prop === 'max-height') popoverMaxHeight = decl.value;
          if (decl.prop === 'overflow-y' && decl.value === 'auto') {
            popoverHasOverflowY = true;
          }
        });
      }
      if (
        rule.selector.includes('[data-web-shell-git-mode-sheet]') &&
        rule.selectors.some((selector) => selector.trim().endsWith('.option'))
      ) {
        rule.walkDecls((decl) => {
          if (decl.prop === 'min-height' && decl.value === '44px')
            sheetOptionFloor = true;
        });
      }
      if (rule.selector.includes('[data-web-shell-git-mode-sheet]')) {
        const parent = rule.parent;
        const at =
          parent?.type === 'atrule' ? `@${parent.name} ${parent.params}` : '';
        sheetSizingAts.push(at);
      }
    });
    // Value, not mere presence: `max-height: none` would satisfy an
    // existence check while leaving the popover unbounded.
    expect(['none', 'initial', 'auto', '']).not.toContain(popoverMaxHeight);
    expect(popoverHasOverflowY).toBe(true);
    expect(sheetOptionFloor).toBe(true);
    expect(sheetSizingAts.length).toBeGreaterThanOrEqual(3);
    expect(sheetSizingAts).toEqual(
      sheetSizingAts.map(() => '@media (hover: none) and (pointer: coarse)'),
    );
  });

  it('keeps the sheet open on Shadow DOM trigger focusin / secondary pointerdown and toggles closed on click', async () => {
    mockMobileSheetMedia();
    const shadowHost = document.createElement('div');
    document.body.appendChild(shadowHost);
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const appMount = document.createElement('div');
    const portalRoot = document.createElement('div');
    shadowRoot.appendChild(appMount);
    shadowRoot.appendChild(portalRoot);
    const shadowReactRoot = createRoot(appMount);
    try {
      await act(async () => {
        shadowReactRoot.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <I18nProvider language="en">
              <GitModePopover
                branch="main"
                intent={{ mode: 'current' }}
                onIntentChange={vi.fn()}
              />
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
      const trigger = appMount.querySelector<HTMLButtonElement>(
        '[data-testid="git-mode-chip"]',
      )!;
      await act(async () => {
        trigger.click();
      });
      // Radix DismissableLayer attaches its document pointerdown listener in
      // a setTimeout(0) macrotask scheduled inside useEffect after commit;
      // yield in a separate act() so the outside-dismiss listener is armed.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(
        portalRoot.querySelector('[data-web-shell-git-mode-sheet]'),
      ).not.toBeNull();

      await act(async () => {
        trigger.focus();
        trigger.dispatchEvent(
          new FocusEvent('focusin', { bubbles: true, composed: true }),
        );
      });
      expect(
        portalRoot.querySelector('[data-web-shell-git-mode-sheet]'),
      ).not.toBeNull();

      await act(async () => {
        trigger.dispatchEvent(
          new MouseEvent('pointerdown', {
            button: 2,
            bubbles: true,
            composed: true,
            cancelable: true,
          }),
        );
      });
      expect(
        portalRoot.querySelector('[data-web-shell-git-mode-sheet]'),
      ).not.toBeNull();

      await act(async () => {
        trigger.click();
      });
      expect(
        portalRoot.querySelector('[data-web-shell-git-mode-sheet]'),
      ).toBeNull();
    } finally {
      await act(async () => shadowReactRoot.unmount());
      shadowHost.remove();
    }
  });
});
