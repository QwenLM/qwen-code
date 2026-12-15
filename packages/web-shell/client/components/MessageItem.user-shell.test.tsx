// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import type { DaemonUserShellMessage } from '../adapters/messageTypes';
import { MessageItem } from './MessageItem';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.clearAllMocks();
});

function shellMessage(
  overrides: Partial<DaemonUserShellMessage> = {},
): DaemonUserShellMessage {
  return {
    id: 'shell-1',
    role: 'user_shell',
    command: 'make test',
    output: 'failed\n',
    cwd: '/home/user/git/worktrees/shell-card',
    ...overrides,
  };
}

function render(node: ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return { root, container };
}

function buttonByText(
  container: HTMLElement,
  label: string,
): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === label,
  );
  expect(match, `button "${label}"`).toBeDefined();
  return match as HTMLButtonElement;
}

describe('MessageItem user_shell integration', () => {
  it('passes structured status, cwd, and shell actions into the card', () => {
    const actions = {
      onRerunCommand: vi.fn(),
      onEditCommand: vi.fn(),
      onOpenTerminal: vi.fn(),
    };
    const { container } = render(
      <I18nProvider language="en">
        <MessageItem
          message={shellMessage({
            status: 'failed',
            exitCode: 7,
            signal: 9,
            error: 'spawn failed',
            originatorClientId: 'client-1',
          })}
          userShellActions={actions}
        />
      </I18nProvider>,
    );
    expect(container.textContent).toContain('exit 7');
    expect(container.textContent).toContain('spawn failed');
    expect(container.textContent).toContain('Signal 9');
    expect(container.textContent).toContain('…/worktrees/shell-card');
    act(() => buttonByText(container, 'Run again').click());
    expect(actions.onRerunCommand).toHaveBeenCalledWith('make test');
    act(() => buttonByText(container, 'Edit command').click());
    expect(actions.onEditCommand).toHaveBeenCalledWith('make test');
    act(() => buttonByText(container, 'Open in terminal').click());
    expect(actions.onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('re-renders when shell ownership, signal, error, and truncation change', () => {
    const actions = {
      clientId: 'client-1',
      onCancelCommand: vi.fn(),
    };
    const message = shellMessage({
      status: 'running',
      originatorClientId: 'client-2',
      executionId: 'exec-1',
    });
    const { root, container } = render(
      <I18nProvider language="en">
        <MessageItem message={message} userShellActions={actions} />
      </I18nProvider>,
    );
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Stop',
      ),
    ).toBe(false);

    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem
            message={{ ...message, originatorClientId: 'client-1' }}
            userShellActions={actions}
          />
        </I18nProvider>,
      ),
    );
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Stop',
      ),
    ).toBe(true);
    act(() => buttonByText(container, 'Stop').click());
    expect(actions.onCancelCommand).toHaveBeenCalledWith('make test', 'exec-1');

    actions.onCancelCommand.mockClear();
    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem
            message={{
              ...message,
              originatorClientId: 'client-1',
              executionId: 'exec-2',
            }}
            userShellActions={actions}
          />
        </I18nProvider>,
      ),
    );
    act(() => buttonByText(container, 'Stop').click());
    expect(actions.onCancelCommand).toHaveBeenCalledWith('make test', 'exec-2');

    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem
            message={{ ...message, status: 'failed', signal: 9 }}
            userShellActions={actions}
          />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('Signal 9');

    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem
            message={{
              ...message,
              status: 'failed',
              signal: 9,
              error: 'spawn failed',
            }}
            userShellActions={actions}
          />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('spawn failed');

    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem
            message={{
              ...message,
              status: 'failed',
              signal: 9,
              error: 'spawn failed',
              truncated: true,
            }}
            userShellActions={actions}
          />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).toContain('Output preview truncated');
  });

  it('re-renders when structured status fields change on the same message', () => {
    const message = shellMessage({ status: 'running' });
    const { root, container } = render(
      <I18nProvider language="en">
        <MessageItem message={message} />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-shell-card-status="running"]'),
    ).not.toBeNull();
    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem
            message={{ ...message, status: 'failed', exitCode: 2 }}
          />
        </I18nProvider>,
      ),
    );
    expect(
      container.querySelector('[data-shell-card-status="failed"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('exit 2');
  });
});
