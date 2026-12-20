// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { I18nProvider } from '../i18n';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FirstTaskSuggestions,
  useFirstTaskSuggestions,
  WelcomeSuggestions,
} from './WelcomeSuggestions';

const WORKSPACE = {
  id: 'ws-a',
  cwd: '/workspace/a',
  displayName: 'Workspace A',
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('WelcomeSuggestions', () => {
  it('requires a matching first-use signal and retires it on session entry', () => {
    function Probe({
      sessionId,
      fresh,
      cwd,
    }: {
      sessionId?: string;
      fresh?: true;
      cwd?: string;
    }) {
      const render = useFirstTaskSuggestions(
        {
          status: 'connected',
          capabilities: {
            v: 1,
            mode: 'http-bridge',
            features: [],
            modelServices: [],
            firstTaskAvailable: fresh,
            workspaces: [{ ...WORKSPACE, primary: true, trusted: true }],
          },
        },
        sessionId,
        cwd,
      );
      return render ? 'available' : null;
    }
    act(() => root.render(<Probe cwd={WORKSPACE.cwd} />));
    expect(container.textContent).toBe('');
    act(() => root.render(<Probe fresh cwd="/other" />));
    expect(container.textContent).toBe('');
    act(() => root.render(<Probe fresh cwd={WORKSPACE.cwd} />));
    expect(container.textContent).toBe('available');
    act(() => root.render(<Probe fresh sessionId="s1" />));
    act(() => root.render(<Probe fresh cwd={WORKSPACE.cwd} />));
    expect(container.textContent).toBe('');
  });

  it('requires a connected status and an eligible primary workspace', () => {
    const workspace = { ...WORKSPACE, primary: true, trusted: true };
    function Probe({
      status,
      entry,
    }: {
      status: 'connected' | 'connecting';
      entry: typeof workspace & {
        ssh?: { host: string; directory: string };
        kind?: 'live';
      };
    }) {
      const render = useFirstTaskSuggestions(
        {
          status,
          capabilities: {
            v: 1,
            mode: 'http-bridge',
            features: [],
            modelServices: [],
            firstTaskAvailable: true,
            workspaces: [entry],
          },
        },
        undefined,
        WORKSPACE.cwd,
      );
      return render ? 'available' : null;
    }
    act(() => root.render(<Probe status="connecting" entry={workspace} />));
    expect(container.textContent).toBe('');
    for (const entry of [
      { ...workspace, primary: false },
      { ...workspace, trusted: false },
      { ...workspace, ssh: { host: 'devbox', directory: '/repo' } },
      { ...workspace, kind: 'live' as const },
    ]) {
      act(() => root.render(<Probe status="connected" entry={entry} />));
      expect(container.textContent).toBe('');
    }
    act(() => root.render(<Probe status="connected" entry={workspace} />));
    expect(container.textContent).toBe('available');
  });

  it('keeps the first-task renderer stable across rerenders for the same workspace', () => {
    const capabilities = {
      v: 1,
      mode: 'http-bridge',
      features: [],
      modelServices: [],
      firstTaskAvailable: true as const,
      workspaces: [{ ...WORKSPACE, primary: true, trusted: true }],
    };
    const renderers: Array<unknown> = [];
    function Probe({ tick }: { tick: number }) {
      const render = useFirstTaskSuggestions(
        { status: 'connected', capabilities },
        undefined,
        WORKSPACE.cwd,
      );
      renderers.push(render);
      return <span>{tick}</span>;
    }
    act(() => root.render(<Probe tick={0} />));
    act(() => root.render(<Probe tick={1} />));
    expect(typeof renderers[0]).toBe('function');
    expect(renderers[1]).toBe(renderers[0]);
  });

  it('only fills an editor that is still empty when clicked', () => {
    const editor = {
      hasInput: vi.fn(() => false),
      getText: vi.fn(() => ''),
      isShellMode: vi.fn(() => false),
      setText: vi.fn(),
    };
    act(() =>
      root.render(
        <I18nProvider language="en">
          <FirstTaskSuggestions workspace={WORKSPACE} editor={editor} />
        </I18nProvider>,
      ),
    );
    const buttons = container.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    editor.getText.mockReturnValueOnce(' ');
    buttons[0]!.click();
    editor.hasInput.mockReturnValueOnce(true);
    buttons[0]!.click();
    editor.isShellMode.mockReturnValueOnce(true);
    buttons[1]!.click();
    expect(editor.setText).not.toHaveBeenCalled();
    buttons[0]!.click();
    buttons[1]!.click();
    expect(editor.setText).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('main files'),
    );
    expect(editor.setText).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('locally'),
    );
  });

  it('renders rows with decorative icons, inline descriptions, tooltips, and invokes onSelect', () => {
    const onSelect = vi.fn();
    const suggestions = [
      {
        title: 'Start with a plan',
        description: 'Align on implementation before writing code',
        prompt: 'Create a plan first',
      },
      {
        title: 'Debug an issue',
        prompt: 'Find root causes',
      },
    ] as const;

    act(() => {
      root.render(
        <WelcomeSuggestions
          workspace={WORKSPACE}
          suggestions={suggestions}
          label="Task suggestions"
          onSelect={onSelect}
        />,
      );
    });

    const list = container.querySelector('ul[role="list"]');
    expect(list?.getAttribute('aria-label')).toBe('Task suggestions');

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(2);

    expect(buttons[0]?.getAttribute('title')).toBe(
      'Start with a plan — Align on implementation before writing code',
    );
    expect(buttons[0]?.textContent).toBe(
      'Start with a plan Align on implementation before writing code',
    );
    expect(buttons[1]?.getAttribute('title')).toBe('Debug an issue');
    expect(buttons[1]?.textContent).toBe('Debug an issue');

    for (const button of buttons) {
      const icon = button.querySelector('svg');
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute('aria-hidden')).toBe('true');
    }

    act(() => {
      buttons[1]?.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(1);
  });

  it('delegates rendering to the custom render prop when provided', () => {
    const onSelect = vi.fn();
    const suggestions = [
      {
        title: 'Custom task',
        description: 'Should not render default list',
        prompt: 'Do custom task',
      },
    ] as const;

    act(() => {
      root.render(
        <WelcomeSuggestions
          workspace={WORKSPACE}
          suggestions={suggestions}
          label="Task suggestions"
          onSelect={onSelect}
          render={({ suggestions: items, onSelect: handleSelect }) => (
            <div data-testid="custom-suggestions">
              {items.map((item, index) => (
                <button
                  key={item.title}
                  type="button"
                  onClick={() => handleSelect(index)}
                >
                  {item.title}
                </button>
              ))}
            </div>
          )}
        />,
      );
    });

    expect(container.querySelector('ul[role="list"]')).toBeNull();
    const customButton = container.querySelector(
      '[data-testid="custom-suggestions"] button',
    ) as HTMLButtonElement | null;
    expect(customButton).not.toBeNull();

    act(() => {
      customButton?.click();
    });
    expect(onSelect).toHaveBeenCalledWith(0);
  });
});
