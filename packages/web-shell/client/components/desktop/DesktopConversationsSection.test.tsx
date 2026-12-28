// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { DesktopConversationsSection } from './DesktopConversationsSection';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const invoke = vi.fn();

function setDesktopBridge(present: boolean): void {
  if (present) {
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
  } else {
    delete (window as { __TAURI__?: unknown }).__TAURI__;
  }
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (command: string) => {
    if (command === 'conversations_dir_state') {
      return { configuredDir: null, effectiveDir: null };
    }
    return null;
  });
  setDesktopBridge(true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setDesktopBridge(false);
});

async function render(): Promise<void> {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <DesktopConversationsSection />
      </I18nProvider>,
    );
  });
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((item) => item.textContent?.includes(label));
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

describe('DesktopConversationsSection', () => {
  it('renders nothing outside the desktop shell', async () => {
    setDesktopBridge(false);
    await render();
    expect(container.textContent).toBe('');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('shows the daemon default and the no-migration warning', async () => {
    await render();
    expect(container.textContent).toContain('Conversations folder');
    expect(container.textContent).toContain('Daemon default');
    expect(container.textContent).toContain('nothing is moved or deleted');
    expect(container.textContent).toContain('Default');
    expect(invoke).toHaveBeenCalledWith('conversations_dir_state');
  });

  it('persists a picked folder and reports the restart', async () => {
    let configured: string | null = null;
    invoke.mockImplementation(async (command: string) => {
      if (command === 'conversations_dir_state') {
        return { configuredDir: configured, effectiveDir: configured };
      }
      if (command === 'choose_conversations_dir') {
        configured = '/Users/dev/LocalConversations';
        return configured;
      }
      return null;
    });
    await render();
    await act(async () => button('Choose folder').click());
    expect(invoke).toHaveBeenCalledWith('choose_conversations_dir');
    expect(container.textContent).toContain('/Users/dev/LocalConversations');
    expect(container.textContent).toContain('restarting');
    expect(container.textContent).not.toContain('Default');
  });

  it('keeps the current folder when the picker is dismissed', async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === 'conversations_dir_state') {
        return { configuredDir: null, effectiveDir: null };
      }
      return null;
    });
    await render();
    await act(async () => button('Choose folder').click());
    expect(container.textContent).toContain('Default');
    expect(container.textContent).not.toContain('restarting');
  });

  it('resets a custom folder back to the default', async () => {
    let configured: string | null = '/Users/dev/LocalConversations';
    invoke.mockImplementation(async (command: string) => {
      if (command === 'conversations_dir_state') {
        return { configuredDir: configured, effectiveDir: configured };
      }
      if (command === 'reset_conversations_dir') {
        configured = null;
        return null;
      }
      return null;
    });
    await render();
    expect(container.textContent).toContain('/Users/dev/LocalConversations');
    await act(async () => button('Use default').click());
    expect(invoke).toHaveBeenCalledWith('reset_conversations_dir');
    expect(container.textContent).toContain('Default');
  });

  it('surfaces a failed change without losing the current folder', async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === 'conversations_dir_state') {
        return {
          configuredDir: '/Users/dev/LocalConversations',
          effectiveDir: '/Users/dev/LocalConversations',
        };
      }
      throw new Error('picker exploded');
    });
    await render();
    await act(async () => button('Choose folder').click());
    expect(container.textContent).toContain('Could not change the folder');
    expect(container.textContent).toContain('picker exploded');
    expect(container.textContent).toContain('/Users/dev/LocalConversations');
  });

  it('keeps the saved folder when the post-mutation refresh fails', async () => {
    let reads = 0;
    invoke.mockImplementation(async (command: string) => {
      if (command === 'conversations_dir_state') {
        reads += 1;
        if (reads === 1) {
          return { configuredDir: null, effectiveDir: null };
        }
        throw new Error('bridge reset during restart');
      }
      if (command === 'choose_conversations_dir') {
        return '/Users/dev/LocalConversations';
      }
      return null;
    });
    await render();
    expect(container.textContent).toContain('Desktop');
    expect(container.textContent).toContain('Default');
    await act(async () => button('Choose folder').click());
    expect(container.textContent).toContain('/Users/dev/LocalConversations');
    expect(container.textContent).toContain('restarting');
    expect(container.textContent).not.toContain('Could not change the folder');
    expect(container.textContent).not.toContain('Default');
  });
});
