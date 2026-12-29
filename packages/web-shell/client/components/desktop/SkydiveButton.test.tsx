// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SkydiveButton } from './SkydiveButton';

let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;

beforeEach(() => {
  container = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(container, portal);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  portal.remove();
  vi.unstubAllGlobals();
});

function render(workspace?: ComponentProps<typeof SkydiveButton>['workspace']) {
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={portal}>
        <SkydiveButton workspace={workspace} />
      </WebShellPortalRootContext.Provider>,
    );
  });
}

function mockDesktop(invoke = vi.fn().mockResolvedValue(undefined)) {
  vi.stubGlobal('__QWEN_CODE_SKYDIVE__', 'test-document-token');
  vi.stubGlobal('__TAURI__', { core: { invoke } });
  return invoke;
}

describe('SkydiveButton', () => {
  it('is absent unless Desktop enables the capability', () => {
    vi.stubGlobal('__TAURI__', { core: { invoke: vi.fn() } });
    render();
    expect(container.querySelector('button')).toBeNull();
  });

  it('observes Desktop authorization after the Web Shell mounts', () => {
    vi.stubGlobal('__TAURI__', { core: { invoke: vi.fn() } });
    render();
    expect(container.querySelector('button')).toBeNull();
    act(() => {
      vi.stubGlobal('__QWEN_CODE_SKYDIVE__', 'test-document-token');
      window.dispatchEvent(new Event('qwen-skydive-ready'));
    });
    expect(container.querySelector('button')?.getAttribute('aria-label')).toBe(
      'Open Skydive',
    );
  });

  it('shows a top tooltip for keyboard focus and only opens on activation', async () => {
    const invoke = mockDesktop();
    render();
    const button = container.querySelector('button')!;
    expect(button.getAttribute('aria-label')).toBe('Open Skydive');
    await act(async () => button.focus());
    const tooltip = portal.querySelector('[data-slot="tooltip-content"]');
    expect(tooltip?.getAttribute('data-side')).toBe('top');
    expect(tooltip?.textContent).toContain('Open Skydive');
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_skydive', {
      documentToken: 'test-document-token',
    });
  });

  it('coalesces pending activations and lets the user retry a failed launch', async () => {
    let finish: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const invoke = mockDesktop(
      vi
        .fn()
        .mockReturnValueOnce(pending)
        .mockRejectedValueOnce(new Error('Launch failed'))
        .mockResolvedValueOnce(undefined),
    );
    render();
    const button = container.querySelector('button')!;
    await act(async () => {
      button.click();
      button.click();
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await act(async () => button.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Skydive could not open',
    );
    await act(async () => button.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('passes the current workspace as a selector for Desktop to verify', async () => {
    const invoke = mockDesktop();
    const workspace = {
      id: 'workspace-b',
      cwd: '/repo/workspace-b',
      origin: 'http://127.0.0.1:43100',
    };
    render(workspace);
    await act(async () => container.querySelector('button')!.click());
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_skydive', {
      documentToken: 'test-document-token',
      workspace,
    });
  });

  it.each([
    ['ArrowDown', false, 'Left', 'left'],
    ['F10', true, 'Center', 'center'],
    ['ContextMenu', false, 'Right', 'right'],
  ])(
    'opens positions with %s and sends only a scoped position request',
    async (key, shiftKey, label, position) => {
      const invoke = mockDesktop();
      const workspace = { id: 'position-workspace' };
      render(workspace);
      const button = container.querySelector('button')!;
      await act(async () => {
        button.focus();
        button.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            shiftKey,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(invoke).not.toHaveBeenCalled();
      const dialog = portal.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain('Skydive position');
      expect(dialog.contains(document.activeElement)).toBe(true);
      const option = [...dialog.querySelectorAll('button')].find(
        (choice) => choice.textContent === label,
      )!;
      await act(async () => option.click());
      expect(invoke).toHaveBeenCalledExactlyOnceWith('set_skydive_position', {
        documentToken: 'test-document-token',
        workspace,
        position,
      });
      expect(portal.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => {
        await vi.waitFor(() => expect(document.activeElement).toBe(button));
      });
    },
  );

  it('dismisses the position picker on Escape without launching', async () => {
    const invoke = mockDesktop();
    render();
    const button = container.querySelector('button')!;
    await act(async () => {
      button.focus();
      button.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(portal.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      await vi.waitFor(() => expect(document.activeElement).toBe(button));
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps the position picker open if no preview is available', async () => {
    const invoke = mockDesktop(
      vi.fn().mockRejectedValue(new Error('No preview')),
    );
    render();
    const button = container.querySelector('button')!;
    await act(async () => {
      button.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const dialog = portal.querySelector('[role="dialog"]')!;
    await act(async () =>
      [...dialog.querySelectorAll('button')]
        .find((choice) => choice.textContent === 'Left')!
        .click(),
    );
    expect(portal.querySelector('[role="alert"]')?.textContent).toContain(
      'Open it in this workspace',
    );
    expect(invoke).toHaveBeenCalledExactlyOnceWith('set_skydive_position', {
      documentToken: 'test-document-token',
      position: 'left',
    });
  });

  it('offers only configured model modes and sends the selected mode after consent', async () => {
    const invoke = mockDesktop(
      vi
        .fn()
        .mockResolvedValueOnce({ live: false, picture: true })
        .mockResolvedValueOnce(null),
    );
    const workspace = { id: 'picture-workspace' };
    render(workspace);
    await act(async () => container.querySelector('button')!.click());
    const dialog = portal.querySelector('[role="dialog"]')!;
    const buttons = [...dialog.querySelectorAll('button')];
    expect(buttons.some((button) => button.textContent === 'Live')).toBe(false);
    expect(
      buttons.some((button) => button.textContent === 'Live Ink preview'),
    ).toBe(false);
    expect(
      buttons.some((button) => button.textContent === 'Live via room'),
    ).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () =>
      buttons.find((button) => button.textContent === 'Picture')!.click(),
    );
    expect(invoke).toHaveBeenNthCalledWith(2, 'open_skydive', {
      documentToken: 'test-document-token',
      workspace,
      mode: 'picture',
    });
    expect(portal.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([
    [true, 'Live', 'live'],
    [true, 'Live via room', 'live-room'],
    [false, 'Live via room', 'live-room'],
  ])(
    'offers direct Live when %s and opens %s only when selected',
    async (live, label, mode) => {
      const invoke = mockDesktop(
        vi
          .fn()
          .mockResolvedValueOnce({ live, liveRoom: true, picture: false })
          .mockResolvedValueOnce(null),
      );
      const workspace = { id: 'live-workspace' };
      render(workspace);
      await act(async () => container.querySelector('button')!.click());
      const dialog = portal.querySelector('[role="dialog"]')!;
      const buttons = [...dialog.querySelectorAll('button')];
      expect(buttons.some((button) => button.textContent === 'Live')).toBe(
        live,
      );
      expect(dialog.textContent).not.toContain('Configure a model');
      expect(invoke).toHaveBeenCalledTimes(1);
      const choice = buttons.find((button) => button.textContent === label);
      expect(choice).toBeDefined();
      await act(async () => choice!.click());
      expect(invoke).toHaveBeenNthCalledWith(2, 'open_skydive', {
        documentToken: 'test-document-token',
        workspace,
        mode,
      });
    },
  );

  it('launches the installed Live Ink profile only after it is selected', async () => {
    const invoke = mockDesktop(
      vi
        .fn()
        .mockResolvedValueOnce({ live: true, liveInk: true, picture: false })
        .mockResolvedValueOnce(null),
    );
    const workspace = { id: 'ink-workspace' };
    render(workspace);
    await act(async () => container.querySelector('button')!.click());
    const buttons = [...portal.querySelectorAll('[role="dialog"] button')];
    expect(buttons.some((button) => button.textContent === 'Live')).toBe(true);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_skydive', {
      documentToken: 'test-document-token',
      workspace,
    });
    await act(async () =>
      buttons
        .find((button) => button.textContent === 'Live Ink preview')!
        .click(),
    );
    expect(invoke).toHaveBeenNthCalledWith(2, 'open_skydive', {
      documentToken: 'test-document-token',
      workspace,
      mode: 'live-ink',
    });
  });

  it('allows explicit local preview without a configured model', async () => {
    const invoke = mockDesktop(
      vi
        .fn()
        .mockResolvedValueOnce({ live: false, picture: false })
        .mockResolvedValueOnce(null),
    );
    render();
    await act(async () => container.querySelector('button')!.click());
    const dialog = portal.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Configure a model in Qwen Code');
    const local = [...dialog.querySelectorAll('button')].find(
      (button) => button.textContent === 'Local preview',
    )!;
    await act(async () => local.click());
    expect(invoke).toHaveBeenNthCalledWith(2, 'open_skydive', {
      documentToken: 'test-document-token',
      mode: 'local',
    });
  });

  it('restores the launcher after dismissing mode selection without starting Skydive', async () => {
    const invoke = mockDesktop(
      vi.fn().mockResolvedValue({ live: true, picture: false }),
    );
    render();
    const launcher = container.querySelector('button')!;
    await act(async () => launcher.click());
    expect(portal.querySelector('[role="dialog"]')?.textContent).not.toContain(
      'Live Ink preview',
    );
    await act(async () =>
      portal
        .querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!
        .click(),
    );
    expect(portal.querySelector('[role="dialog"]')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.waitFor(() => expect(document.activeElement).toBe(launcher));
    });
    await act(async () => launcher.click());
    expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
    expect(invoke).toHaveBeenNthCalledWith(2, 'open_skydive', {
      documentToken: 'test-document-token',
    });
  });

  it('discards the result of a mode check for a workspace that was replaced', async () => {
    let finish: (modes: { live: boolean; picture: boolean }) => void = () =>
      undefined;
    const invoke = mockDesktop(
      vi.fn().mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      ),
    );
    render({ id: 'before' });
    await act(async () => container.querySelector('button')!.click());
    render({ id: 'after' });
    await act(async () => finish({ live: true, picture: true }));
    expect(portal.querySelector('[role="dialog"]')).toBeNull();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_skydive', {
      documentToken: 'test-document-token',
      workspace: { id: 'before' },
    });
  });
});
