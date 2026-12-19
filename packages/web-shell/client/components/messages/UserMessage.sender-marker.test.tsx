// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { MessageSenderProvider } from '../../messageSenderContext';
import { UserMessage } from './UserMessage';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted.push({ root, container });
  return container;
}

describe('UserMessage sender marker', () => {
  it('labels the parent session and omits the workspace prefix in-workspace', () => {
    const container = render(
      <I18nProvider language="en">
        <MessageSenderProvider
          value={{ parentSessionId: 'caller', workspaceCwd: '/work/projA' }}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller',
              workspaceCwd: '/work/projA',
              title: 'Caller',
            }}
          />
        </MessageSenderProvider>
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toBe('Parent session · Caller');
  });

  it('keeps the workspace prefix for a cross-workspace parent', () => {
    const container = render(
      <I18nProvider language="en">
        <MessageSenderProvider
          value={{ parentSessionId: 'caller', workspaceCwd: '/work/projB' }}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller',
              workspaceCwd: '/work/projA',
              title: 'Caller',
            }}
          />
        </MessageSenderProvider>
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toBe('Parent session · projA · Caller');
  });

  it('falls back to the resolved title, then the short id, never Untitled', () => {
    const resolveSenderTitle = vi.fn(() => 'Catalog Name');
    const container = render(
      <I18nProvider language="en">
        <MessageSenderProvider
          value={{ workspaceCwd: '/work/projA', resolveSenderTitle }}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller',
              workspaceCwd: '/work/projA',
            }}
          />
        </MessageSenderProvider>
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toBe('From projA · Catalog Name');
    expect(resolveSenderTitle).toHaveBeenCalledWith('caller', '/work/projA');
    const container2 = render(
      <I18nProvider language="en">
        <MessageSenderProvider
          value={{
            workspaceCwd: '/work/projA',
            resolveSenderTitle: () => undefined,
          }}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'abcdefgh12345678',
              workspaceCwd: '/work/projA',
            }}
          />
        </MessageSenderProvider>
      </I18nProvider>,
    );
    expect(
      container2.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toBe('From projA · abcdefgh');
  });

  it('opens the sender session when the host allows navigation', () => {
    const onOpenSession = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <MessageSenderProvider
          value={{ workspaceCwd: '/work/projA', onOpenSession }}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller',
              workspaceCwd: '/work/projA',
              title: 'Caller',
            }}
          />
        </MessageSenderProvider>
      </I18nProvider>,
    );
    const pill = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-user-sent-from]',
    );
    expect(pill?.tagName).toBe('BUTTON');
    act(() => pill?.click());
    expect(onOpenSession).toHaveBeenCalledWith({
      sessionId: 'caller',
      workspaceCwd: '/work/projA',
      title: 'Caller',
    });
  });

  it('renders a static pill without an open callback', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="look"
          sentFrom={{
            type: 'source',
            sessionId: 'caller',
            workspaceCwd: '/work/projA',
            title: 'Caller',
          }}
        />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.tagName,
    ).toBe('DIV');
  });

  it('keeps a host-refused sender static instead of opening it', () => {
    const onOpenSession = Object.assign(vi.fn(), {
      canOpen: () => false,
    });
    const container = render(
      <I18nProvider language="en">
        <MessageSenderProvider
          value={{ workspaceCwd: '/work/projA', onOpenSession }}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller',
              workspaceCwd: '/work/projA',
              title: 'Caller',
            }}
          />
        </MessageSenderProvider>
      </I18nProvider>,
    );
    const pill = container.querySelector('[data-web-shell-user-sent-from]');
    expect(pill?.tagName).toBe('DIV');
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('leaves the sent-to target plain and never parent- or navigation-styled', () => {
    const onOpenSession = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <MessageSenderProvider
          value={{
            parentSessionId: 'caller',
            workspaceCwd: '/work/projA',
            onOpenSession,
          }}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller',
              workspaceCwd: '/work/projA',
              title: 'Caller',
              origin: 'user',
            }}
            sentTo={{
              sessionId: 'caller',
              workspaceCwd: '/work/projA',
              title: 'Target',
            }}
          />
        </MessageSenderProvider>
      </I18nProvider>,
    );
    const from = container.querySelector('[data-web-shell-user-sent-from]')!;
    const to = container.querySelector('[data-web-shell-user-sent-to]')!;
    expect(from.tagName).toBe('BUTTON');
    expect(from.querySelector('svg')).not.toBeNull();
    expect(from.textContent).toContain('Sent by person');
    expect(to.tagName).toBe('DIV');
    expect(to.textContent).toBe('To projA · Target');
    expect(to.querySelector('svg')).toBeNull();
    expect(to.className).not.toBe(from.className);
  });

  it('badges a person-forwarded message and tints the forwarded bubble', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage
          content="look"
          sentFrom={{
            type: 'source',
            sessionId: 'caller',
            workspaceCwd: '/work/projA',
            title: 'Caller',
            origin: 'user',
          }}
        />
      </I18nProvider>,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toContain('Sent by person');
    const bubble = container.querySelector('[data-web-shell-user-bubble]');
    expect(bubble?.className).toContain('forwardedBubble');
  });

  it('does not tint a locally typed bubble', () => {
    const container = render(
      <I18nProvider language="en">
        <UserMessage content="look" />
      </I18nProvider>,
    );
    const bubble = container.querySelector('[data-web-shell-user-bubble]');
    expect(bubble?.className).not.toContain('forwardedBubble');
  });

  it('keeps scheduled-task and automatic-trigger bubbles out of the forwarded style', () => {
    const annotation = {
      type: 'source' as const,
      sessionId: 'caller',
      workspaceCwd: '/work/projA',
      title: 'Caller',
    };
    const scheduledContent = [
      'Scheduled task: Review PRs',
      'Task ID: task-1',
      'Schedule: 0 * * * *',
      'Triggered at: 2026-08-26T07:27:00.000Z',
      'Trigger: scheduled',
      'Session: new chat for this run',
      '',
      'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.',
      '',
      'review the next PR',
    ].join('\n');
    const scheduled = render(
      <I18nProvider language="en">
        <UserMessage content={scheduledContent} sentFrom={annotation} />
      </I18nProvider>,
    );
    const scheduledBubble = scheduled.querySelector(
      '[data-web-shell-user-bubble]',
    );
    expect(scheduledBubble).not.toBeNull();
    expect(scheduledBubble?.className).not.toContain('forwardedBubble');

    const automatic = render(
      <I18nProvider language="en">
        <UserMessage
          content="/loop check"
          source="cron"
          sentFrom={annotation}
        />
      </I18nProvider>,
    );
    const automaticBubble = automatic.querySelector(
      '[data-web-shell-user-bubble]',
    );
    expect(automaticBubble).not.toBeNull();
    expect(automaticBubble?.className).not.toContain('forwardedBubble');
  });
});
