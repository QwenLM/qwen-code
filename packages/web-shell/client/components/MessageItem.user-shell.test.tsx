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

  it('re-renders the same shell message for every compared field', () => {
    const actions = { clientId: 'client-1', onCancelCommand: vi.fn() };
    const base = shellMessage({
      command: 'make test',
      output: 'out',
      status: 'failed',
      exitCode: 1,
    });
    const cases: Array<{
      from: Partial<DaemonUserShellMessage>;
      to: Partial<DaemonUserShellMessage>;
      text: string;
    }> = [
      {
        from: { command: 'old-cmd' },
        to: { command: 'new-cmd' },
        text: 'new-cmd',
      },
      {
        from: { output: 'old-out' },
        to: { output: 'new-out' },
        text: 'new-out',
      },
      {
        from: { cwd: '/w/old-dir' },
        to: { cwd: '/w/new-dir' },
        text: 'new-dir',
      },
      {
        from: { status: 'failed', exitCode: null },
        to: { status: 'aborted', exitCode: null },
        text: 'Aborted',
      },
      {
        from: { status: 'failed', exitCode: 1 },
        to: { status: 'failed', exitCode: 2 },
        text: 'exit 2',
      },
      {
        from: { status: 'failed', exitCode: null, signal: 9 },
        to: { status: 'failed', exitCode: null, signal: 10 },
        text: 'Signal 10',
      },
      {
        from: { status: undefined, exitCode: null, aborted: false },
        to: { status: undefined, exitCode: null, aborted: true },
        text: 'Aborted',
      },
      {
        from: { status: undefined, exitCode: null, timedOut: false },
        to: { status: undefined, exitCode: null, timedOut: true },
        text: 'Timed out',
      },
      {
        from: { status: 'completed', exitCode: 0, truncated: false },
        to: { status: 'completed', exitCode: 0, truncated: true },
        text: 'Output preview truncated',
      },
      {
        from: { status: 'completed', exitCode: 0, durationMs: 1000 },
        to: { status: 'completed', exitCode: 0, durationMs: 2500 },
        text: '2.5s',
      },
      {
        from: {
          status: 'running',
          exitCode: undefined,
          originatorClientId: 'client-2',
        },
        to: {
          status: 'running',
          exitCode: undefined,
          originatorClientId: 'client-1',
        },
        text: 'Stop',
      },
      {
        from: { status: 'failed', exitCode: null, error: 'old error' },
        to: { status: 'failed', exitCode: null, error: 'new error' },
        text: 'new error',
      },
    ];
    for (const entry of cases) {
      const { root, container } = render(
        <I18nProvider language="en">
          <MessageItem
            message={{ ...base, ...entry.from }}
            userShellActions={actions}
          />
        </I18nProvider>,
      );
      expect(container.textContent).not.toContain(entry.text);
      act(() =>
        root.render(
          <I18nProvider language="en">
            <MessageItem
              message={{ ...base, ...entry.to }}
              userShellActions={actions}
            />
          </I18nProvider>,
        ),
      );
      expect(container.textContent).toContain(entry.text);
    }

    const message = shellMessage({
      status: 'running',
      originatorClientId: 'client-1',
      executionId: 'exec-1',
    });
    const { root, container } = render(
      <I18nProvider language="en">
        <MessageItem message={message} userShellActions={actions} />
      </I18nProvider>,
    );
    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem
            message={{ ...message, executionId: 'exec-2' }}
            userShellActions={actions}
          />
        </I18nProvider>,
      ),
    );
    act(() => buttonByText(container, 'Stop').click());
    expect(actions.onCancelCommand).toHaveBeenLastCalledWith(
      'make test',
      'exec-2',
    );
  });
});
