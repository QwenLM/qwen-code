// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { TOUCH_COMPOSER_QUERY } from '../../hooks/useIsTouchComposer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { AddWorkspaceDialog } = await import('./AddWorkspaceDialog');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language="en">{node}</I18nProvider>);
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('AddWorkspaceDialog touch input sizing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function checkActions(touch: boolean, folderBrowser = true) {
    const submit = document.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    const actions = submit.parentElement!.querySelectorAll('button');
    expect(actions).toHaveLength(2);
    for (const button of actions) {
      expect(button.classList.contains('h-11')).toBe(touch);
      expect(button.classList.contains('sm:flex-none')).toBe(
        !touch || !folderBrowser,
      );
    }
    const header = document.querySelectorAll(
      'button[aria-label="Fullscreen"], button[data-dialog-close]',
    );
    expect(header).toHaveLength(2);
    for (const button of header) {
      expect(button.classList.contains('size-11')).toBe(touch);
    }
  }

  async function selectGitSource() {
    const trigger = document.querySelector<HTMLElement>(
      '#add-workspace-source',
    )!;
    await act(async () => trigger.click());
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((item) => item.textContent === 'Git repository')!;
    await act(async () => option.click());
  }

  it('keeps input fields >= 16px across md breakpoints on coarse pointers', async () => {
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query === TOUCH_COMPOSER_QUERY,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={vi.fn()}
          browseDirectories
          displayNameEnabled
          gitClone={{
            start: vi.fn(),
            poll: vi.fn(),
            cancel: vi.fn(),
          }}
        />,
      );
      expect(document.activeElement).toBe(
        document.querySelector('button[aria-label="Fullscreen"]'),
      );
      for (const id of ['#add-workspace-path', '#add-workspace-display-name']) {
        const input = document.querySelector<HTMLInputElement>(id)!;
        expect(input.className).toContain('md:text-base');
        expect(input.className).toContain('h-11');
      }
      checkActions(true);
      // Adjacent row buttons must match the 44px touch input height.
      const parentBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Parent folder"]',
      )!;
      expect(parentBtn).not.toBeNull();
      expect(parentBtn.className.split(/\s+/)).toContain('size-11');
      const dirBrowseBtn = Array.from(
        document.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent?.includes('Browse'))!;
      expect(dirBrowseBtn).not.toBeNull();
      expect(dirBrowseBtn.className.split(/\s+/)).toContain('h-11');

      await selectGitSource();
      checkActions(true, false);
      for (const id of [
        '#add-workspace-git-url',
        '#add-workspace-git-target',
      ]) {
        const input = document.querySelector<HTMLInputElement>(id)!;
        expect(input.className).toContain('md:text-base');
        expect(input.className).toContain('h-11');
      }
      const gitBrowseBtn = Array.from(
        document.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent?.includes('Browse'))!;
      expect(gitBrowseBtn).not.toBeNull();
      expect(gitBrowseBtn.className.split(/\s+/)).toContain('h-11');
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it('leaves desktop inputs and adjacent buttons at their compact size on a fine pointer', async () => {
    // Paired negative control: without it, making the touch class
    // unconditional would keep the coarse-pointer case green.
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    try {
      mount(
        <AddWorkspaceDialog
          onClose={vi.fn()}
          onAdd={vi.fn()}
          onPick={vi.fn()}
          browseDirectories
          initialPath="/home/me/"
          onSuggest={async () => ({
            dir: '/home/me',
            sep: '/',
            suggestions: [{ name: 'code', path: '/home/me/code' }],
            truncated: false,
          })}
          displayNameEnabled
          gitClone={{ start: vi.fn(), poll: vi.fn(), cancel: vi.fn() }}
        />,
      );
      expect(document.activeElement).toBe(
        document.querySelector('#add-workspace-path'),
      );
      for (const id of ['#add-workspace-path', '#add-workspace-display-name']) {
        const tokens = document
          .querySelector<HTMLInputElement>(id)!
          .className.split(/\s+/);
        expect(tokens).not.toContain('h-11');
        expect(tokens).not.toContain('md:text-base');
      }
      const parentBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Parent folder"]',
      )!;
      checkActions(false);
      expect(parentBtn.className.split(/\s+/)).not.toContain('size-11');
      const dirBrowseBtn = Array.from(
        document.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent?.includes('Browse'))!;
      expect(dirBrowseBtn.className.split(/\s+/)).not.toContain('h-11');

      const status = document.querySelector('[role="status"]')!;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      const list = document.querySelector('[role="listbox"]')!;
      for (const element of [status, list]) {
        expect(element.classList.contains('max-sm:min-h-28')).toBe(true);
        expect(element.classList.contains('min-h-28')).toBe(false);
      }
      const row = list.querySelector('[role="option"]')!;
      for (const token of ['py-3', 'leading-5']) {
        expect(row.classList.contains(`max-sm:${token}`)).toBe(true);
        expect(row.classList.contains(token)).toBe(false);
      }
    } finally {
      matchMediaSpy.mockRestore();
    }
  });
});
