// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { MobileNewSessionHeaderContext } from './MobileNewSessionHeaderContext';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const originalMatchMedia = window.matchMedia;

afterEach(async () => {
  window.matchMedia = originalMatchMedia;
  await act(async () => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

function mockMobileSheetMedia() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches:
      query.includes('pointer: coarse') || query.includes('max-width: 639px'),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function mount(
  props: React.ComponentProps<typeof MobileNewSessionHeaderContext>,
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <MobileNewSessionHeaderContext {...props} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('MobileNewSessionHeaderContext', () => {
  it('returns null when neither workspace nor git controls are supplied', () => {
    const view = mount({});
    expect(
      view.querySelector('[data-web-shell-mobile-empty-header-context]'),
    ).toBeNull();
  });

  it('renders workspace and git mode chips side-by-side and opens their bottom sheets on mobile', async () => {
    mockMobileSheetMedia();
    const onSelectWorkspace = vi.fn();
    const onGitModeIntentChange = vi.fn();
    const view = mount({
      workspaces: [
        {
          id: 'primary',
          cwd: '/repo/a',
          label: 'repo-a',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/repo/b',
          label: 'repo-b',
          primary: false,
          trusted: true,
        },
      ],
      onSelectWorkspace,
      git: {
        branch: 'main',
        status: {
          v: 2,
          workspaceCwd: '/repo/a',
          branch: 'main',
          conflicted: 1,
        },
        intent: { mode: 'current' },
        onIntentChange: onGitModeIntentChange,
      },
    });

    const bar = view.querySelector(
      '[data-web-shell-mobile-empty-header-context]',
    );
    expect(bar).not.toBeNull();
    const wsBtn = bar!.querySelector<HTMLButtonElement>(
      'button[aria-label="Workspace"]',
    )!;
    const gitBtn = bar!.querySelector<HTMLButtonElement>(
      '[data-testid="git-mode-chip"]',
    )!;
    expect(wsBtn.textContent).toContain('repo-a');
    expect(gitBtn.textContent).toContain('main');
    // Compact collapsed-details badge keeps conflict status visible in the header.
    expect(
      gitBtn.querySelector(
        '[data-tone="error"][data-details-collapsed="true"]',
      ),
    ).not.toBeNull();

    await act(async () => wsBtn.click());
    expect(
      document.querySelector('[data-web-shell-workspace-sheet]'),
    ).not.toBeNull();
    const wsOptions = document.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-workspace-sheet] [role="menuitemradio"]',
    );
    await act(async () => wsOptions[1]!.click());
    expect(onSelectWorkspace).toHaveBeenCalledExactlyOnceWith('/repo/b');
    expect(
      document.querySelector('[data-web-shell-workspace-sheet]'),
    ).toBeNull();

    await act(async () => gitBtn.click());
    const gitSheet = document.querySelector('[data-web-shell-git-mode-sheet]');
    expect(gitSheet).not.toBeNull();
    const worktreeOption = Array.from(
      gitSheet!.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    ).find((button) => button.textContent?.includes('Worktree'))!;
    await act(async () => worktreeOption.click());
    expect(onGitModeIntentChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'worktree',
    });
  });
});
