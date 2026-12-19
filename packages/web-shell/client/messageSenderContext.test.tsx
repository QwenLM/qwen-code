// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  MessageSenderProvider,
  useMessageSender,
  useMessageSenderContextValue,
  type SenderSessionOpener,
} from './messageSenderContext';
import { createSenderNavigationGate } from './senderNavigation';
import { I18nProvider } from './i18n';
import { UserMessage } from './components/messages/UserMessage';
import type { OpenSessionRequest } from './subagentDetailsContext';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type SenderValue = ReturnType<typeof useMessageSender>;
const CLIENT = {} as never;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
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

function Probe({ onValue }: { onValue: (value: SenderValue) => void }) {
  const value = useMessageSender();
  onValue(value);
  return null;
}

function Host({
  peekSenderTitle,
  openSessionPanel,
  onValue,
  currentSessionSummary,
  canOpenSender,
  catalogRevision,
  onOpenSession,
  children,
}: {
  peekSenderTitle?: (
    client: never,
    sessionId: string,
    workspaceCwd: string,
  ) => { displayName?: string; parentSessionId?: string } | undefined;
  openSessionPanel?: (task: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
  onValue: (value: SenderValue) => void;
  currentSessionSummary?: { sessionId?: string; parentSessionId?: string };
  canOpenSender?: (
    request: OpenSessionRequest,
    currentParentSessionId?: string,
    currentLineageResolved?: boolean,
  ) => boolean;
  catalogRevision?: number;
  onOpenSession?: SenderSessionOpener;
  children?: ReactNode;
}) {
  const value = useMessageSenderContextValue({
    currentSessionSummary,
    sessionId: 'self',
    workspaceCwd: '/work/projA',
    client: CLIENT,
    peekSenderTitle: peekSenderTitle as never,
    openSessionPanel,
    canOpenSender,
    catalogRevision,
    onOpenSession,
  });
  return (
    <MessageSenderProvider value={value}>
      <Probe onValue={onValue} />
      {children}
    </MessageSenderProvider>
  );
}

describe('useMessageSenderContextValue', () => {
  it('wires the injected catalog peek, navigation and parent guard', () => {
    const captured: SenderValue[] = [];
    const openSessionPanel = vi.fn();
    const peekSenderTitle = vi.fn(() => ({ displayName: 'Catalog Title' }));
    render(
      <Host
        peekSenderTitle={peekSenderTitle as never}
        openSessionPanel={openSessionPanel}
        currentSessionSummary={{
          sessionId: 'self',
          parentSessionId: 'parent-1',
        }}
        onValue={(value) => captured.push(value)}
      />,
    );
    const value = captured[captured.length - 1];
    expect(value?.parentSessionId).toBe('parent-1');
    expect(value?.resolveSenderTitle?.('sender', '/work/projB')).toBe(
      'Catalog Title',
    );
    expect(peekSenderTitle).toHaveBeenCalledWith(
      expect.anything(),
      'sender',
      '/work/projB',
    );
    const request: OpenSessionRequest = {
      sessionId: 'sender',
      workspaceCwd: '/work/projB',
      title: 'Sender',
    };
    value?.onOpenSession?.(request);
    expect(openSessionPanel).toHaveBeenCalledWith({
      sessionId: 'sender',
      workspaceCwd: '/work/projB',
      label: 'Sender',
    });
  });

  it('leaves resolveSenderTitle undefined without the catalog peek', () => {
    const captured: SenderValue[] = [];
    render(<Host onValue={(value) => captured.push(value)} />);
    const value = captured[captured.length - 1];
    expect(value?.resolveSenderTitle).toBeUndefined();
    expect(value?.parentSessionId).toBeUndefined();
  });

  it('leaves navigation undefined without an openSessionPanel or host opener', () => {
    const captured: SenderValue[] = [];
    render(<Host onValue={(value) => captured.push(value)} />);
    expect(captured[captured.length - 1]?.onOpenSession).toBeUndefined();
  });

  it('drops a stale parentSessionId from another session', () => {
    const captured: SenderValue[] = [];
    render(
      <Host
        currentSessionSummary={{
          sessionId: 'other',
          parentSessionId: 'parent-1',
        }}
        onValue={(value) => captured.push(value)}
      />,
    );
    const value = captured[captured.length - 1];
    expect(value?.parentSessionId).toBeUndefined();
  });

  it('gates navigation through the host predicate and exposes it on the opener', () => {
    const captured: SenderValue[] = [];
    const openSessionPanel = vi.fn();
    const canOpenSender = vi.fn(() => false);
    render(
      <Host
        openSessionPanel={openSessionPanel}
        canOpenSender={canOpenSender}
        onValue={(value) => captured.push(value)}
      />,
    );
    const value = captured[captured.length - 1];
    const request: OpenSessionRequest = {
      sessionId: 'sender',
      workspaceCwd: '/work/projB',
      title: 'Sender',
    };
    expect(value?.onOpenSession?.canOpen?.(request)).toBe(false);
    value?.onOpenSession?.(request);
    expect(openSessionPanel).not.toHaveBeenCalled();
  });

  it('keeps a host-supplied opener static until the lineage resolves, then opens through it', () => {
    const captured: SenderValue[] = [];
    const opener = vi.fn() as SenderSessionOpener;
    opener.canOpen = () => true;
    const request: OpenSessionRequest = { sessionId: 'sender' };
    const build = (currentSessionSummary?: { sessionId?: string }) => (
      <Host
        currentSessionSummary={currentSessionSummary}
        onOpenSession={opener}
        onValue={(value) => captured.push(value)}
      />
    );
    render(build());
    const cold = captured[captured.length - 1];
    expect(cold?.onOpenSession?.canOpen?.(request)).toBe(false);
    cold?.onOpenSession?.(request);
    expect(opener).not.toHaveBeenCalled();

    act(() => mounted[0]!.root.render(build({ sessionId: 'self' })));
    const value = captured[captured.length - 1];
    expect(value?.onOpenSession).not.toBe(opener);
    expect(value?.onOpenSession?.canOpen?.(request)).toBe(true);
    value?.onOpenSession?.(request);
    expect(opener).toHaveBeenCalledWith(request);
  });

  it('keeps a host opener without its own gate static', () => {
    const captured: SenderValue[] = [];
    const opener = vi.fn() as SenderSessionOpener;
    const request: OpenSessionRequest = { sessionId: 'sender' };
    render(
      <Host
        currentSessionSummary={{ sessionId: 'self' }}
        onOpenSession={opener}
        onValue={(value) => captured.push(value)}
      />,
    );
    const value = captured[captured.length - 1];
    expect(value?.onOpenSession?.canOpen?.(request)).toBe(false);
    value?.onOpenSession?.(request);
    expect(opener).not.toHaveBeenCalled();
  });

  it('falls back to the catalog-peek parent when the live summary is missing or stale', () => {
    const captured: SenderValue[] = [];
    const peekSenderTitle = vi.fn((_client: never, sid: string) =>
      sid === 'self'
        ? { displayName: 'Current', parentSessionId: 'parent-1' }
        : { displayName: 'Caller' },
    );
    render(
      <Host
        peekSenderTitle={peekSenderTitle as never}
        onValue={(value) => captured.push(value)}
      />,
    );
    expect(captured[captured.length - 1]?.parentSessionId).toBe('parent-1');

    render(
      <Host
        peekSenderTitle={peekSenderTitle as never}
        currentSessionSummary={{
          sessionId: 'other',
          parentSessionId: 'stale-parent',
        }}
        onValue={(value) => captured.push(value)}
      />,
    );
    expect(captured[captured.length - 1]?.parentSessionId).toBe('parent-1');
  });

  it('hands the resolved catalog-fallback parent to the gate when the live summary is stale', () => {
    const captured: SenderValue[] = [];
    const openSessionPanel = vi.fn();
    const canOpenSender = vi.fn(() => true);
    const peekSenderTitle = vi.fn((_client: never, sid: string) =>
      sid === 'self'
        ? {
            displayName: 'Current',
            parentSessionId: 'daemon-link:grant-1:caller-1',
          }
        : undefined,
    );
    render(
      <Host
        peekSenderTitle={peekSenderTitle as never}
        openSessionPanel={openSessionPanel}
        currentSessionSummary={{
          sessionId: 'other',
          parentSessionId: 'stale-parent',
        }}
        canOpenSender={canOpenSender}
        onValue={(value) => captured.push(value)}
      />,
    );
    const value = captured[captured.length - 1];
    const request: OpenSessionRequest = {
      sessionId: 'caller-1',
      workspaceCwd: '/work/primary',
      title: 'Caller',
    };
    expect(value?.onOpenSession?.canOpen?.(request)).toBe(true);
    value?.onOpenSession?.(request);
    expect(canOpenSender).toHaveBeenNthCalledWith(
      1,
      request,
      'daemon-link:grant-1:caller-1',
      true,
    );
    expect(canOpenSender).toHaveBeenNthCalledWith(
      2,
      request,
      'daemon-link:grant-1:caller-1',
      true,
    );
    expect(openSessionPanel).toHaveBeenCalledOnce();
  });

  it('re-resolves sender titles when the exposed catalog revision advances', () => {
    const captured: SenderValue[] = [];
    let revision = 0;
    const peekSenderTitle = vi.fn(() =>
      revision === 0 ? undefined : { displayName: 'Resolved' },
    );
    const build = () => (
      <I18nProvider language="en">
        <Host
          peekSenderTitle={peekSenderTitle as never}
          catalogRevision={revision}
          onValue={(value) => captured.push(value)}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'abcdefgh12345678',
              workspaceCwd: '/work/projA',
            }}
          />
        </Host>
      </I18nProvider>
    );
    const container = render(build());
    const firstValue = captured[captured.length - 1];
    expect(firstValue?.resolveSenderTitle?.('sender', '/work/projA')).toBe(
      undefined,
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toBe('From projA · abcdefgh');

    revision = 1;
    act(() => mounted[0]!.root.render(build()));
    const nextValue = captured[captured.length - 1];
    expect(nextValue).not.toBe(firstValue);
    expect(nextValue?.resolveSenderTitle?.('sender', '/work/projA')).toBe(
      'Resolved',
    );
    expect(
      container.querySelector('[data-web-shell-user-sent-from]')?.textContent,
    ).toBe('From projA · Resolved');
  });

  it('keeps a sender static through the real gate until the current lineage resolves', () => {
    const workspaces = [
      { cwd: '/work/projA', primary: true, trusted: true },
    ] as never;
    const connection = {
      sessionId: 'self',
      workspaceCwd: '/work/projA',
    } as never;
    const gateFor = (summary?: {
      sessionId?: string;
      parentSessionId?: string;
    }) =>
      createSenderNavigationGate(
        summary as never,
        workspaces,
        undefined,
        connection,
        undefined,
      );
    const sentFrom = {
      type: 'source' as const,
      sessionId: 'caller-1',
      workspaceCwd: '/work/projA',
      title: 'Caller',
    };
    const captured: SenderValue[] = [];
    const openSessionPanel = vi.fn();
    const build = (summary?: {
      sessionId?: string;
      parentSessionId?: string;
    }) => (
      <I18nProvider language="en">
        <Host
          currentSessionSummary={summary}
          openSessionPanel={openSessionPanel}
          canOpenSender={gateFor(summary)}
          onValue={(value) => captured.push(value)}
        >
          <UserMessage content="look" sentFrom={sentFrom} />
        </Host>
      </I18nProvider>
    );
    const container = render(build());
    const coldPill = container.querySelector('[data-web-shell-user-sent-from]');
    expect(coldPill?.tagName).toBe('DIV');
    act(() => (coldPill as HTMLElement | null)?.click());
    expect(openSessionPanel).not.toHaveBeenCalled();

    const summary = { sessionId: 'self' };
    act(() => mounted[0]!.root.render(build(summary)));
    const resolvedPill = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-user-sent-from]',
    );
    expect(resolvedPill?.tagName).toBe('BUTTON');
    act(() => resolvedPill?.click());
    expect(openSessionPanel).toHaveBeenCalledWith({
      sessionId: 'caller-1',
      workspaceCwd: '/work/projA',
      label: 'Caller',
    });
  });

  it('resolves a parentless root session from the catalog cache', () => {
    const workspaces = [
      { cwd: '/work/projA', primary: true, trusted: true },
    ] as never;
    const connection = {
      sessionId: 'self',
      workspaceCwd: '/work/projA',
    } as never;
    const peekSenderTitle = vi.fn((_client: never, sid: string) =>
      sid === 'self' ? { displayName: 'Root session' } : undefined,
    );
    const captured: SenderValue[] = [];
    const openSessionPanel = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <Host
          peekSenderTitle={peekSenderTitle as never}
          openSessionPanel={openSessionPanel}
          canOpenSender={createSenderNavigationGate(
            undefined,
            workspaces,
            undefined,
            connection,
            undefined,
          )}
          onValue={(value) => captured.push(value)}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller-1',
              workspaceCwd: '/work/projA',
              title: 'Caller',
            }}
          />
        </Host>
      </I18nProvider>,
    );
    const pill = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-user-sent-from]',
    );
    expect(pill?.tagName).toBe('BUTTON');
    act(() => pill?.click());
    expect(openSessionPanel).toHaveBeenCalledWith({
      sessionId: 'caller-1',
      workspaceCwd: '/work/projA',
      label: 'Caller',
    });
  });

  it('applies the pane lineage guard to a host-supplied opener', () => {
    const workspaces = [
      { cwd: '/work/projA', primary: true, trusted: true },
    ] as never;
    const appSummary = { sessionId: 'app', workspaceCwd: '/work/projA' };
    const appConnection = {
      sessionId: 'app',
      workspaceCwd: '/work/projA',
    } as never;
    const appGate = createSenderNavigationGate(
      appSummary as never,
      workspaces,
      undefined,
      appConnection,
      undefined,
    );
    const hostOpen = vi.fn() as SenderSessionOpener;
    hostOpen.canOpen = (request) => appGate(request, undefined);
    const sentFrom = {
      type: 'source' as const,
      sessionId: 'caller-1',
      workspaceCwd: '/work/projA',
      title: 'Caller',
    };
    const captured: SenderValue[] = [];
    const build = (summary?: {
      sessionId?: string;
      parentSessionId?: string;
    }) => (
      <I18nProvider language="en">
        <Host
          currentSessionSummary={summary}
          onOpenSession={hostOpen}
          onValue={(value) => captured.push(value)}
        >
          <UserMessage content="look" sentFrom={sentFrom} />
        </Host>
      </I18nProvider>
    );
    const container = render(
      build({
        sessionId: 'self',
        parentSessionId: 'daemon-link:grant-1:caller-1',
      }),
    );
    const remotePill = container.querySelector(
      '[data-web-shell-user-sent-from]',
    );
    expect(remotePill?.tagName).toBe('DIV');
    act(() => (remotePill as HTMLElement | null)?.click());
    expect(hostOpen).not.toHaveBeenCalled();

    act(() => mounted[0]!.root.render(build({ sessionId: 'self' })));
    const localPill = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-user-sent-from]',
    );
    expect(localPill?.tagName).toBe('BUTTON');
    act(() => localPill?.click());
    expect(hostOpen).toHaveBeenCalledWith({
      sessionId: 'caller-1',
      workspaceCwd: '/work/projA',
      title: 'Caller',
    });
  });

  it('respects a host opener predicate that refuses the sender', () => {
    const captured: SenderValue[] = [];
    const hostOpen = vi.fn() as SenderSessionOpener;
    hostOpen.canOpen = () => false;
    const request: OpenSessionRequest = { sessionId: 'caller-1' };
    const container = render(
      <I18nProvider language="en">
        <Host
          currentSessionSummary={{ sessionId: 'self' }}
          onOpenSession={hostOpen}
          onValue={(value) => captured.push(value)}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller-1',
              workspaceCwd: '/work/projA',
              title: 'Caller',
            }}
          />
        </Host>
      </I18nProvider>,
    );
    const pill = container.querySelector('[data-web-shell-user-sent-from]');
    expect(pill?.tagName).toBe('DIV');
    act(() => (pill as HTMLElement | null)?.click());
    const value = captured[captured.length - 1];
    expect(value?.onOpenSession?.canOpen?.(request)).toBe(false);
    value?.onOpenSession?.(request);
    expect(hostOpen).not.toHaveBeenCalled();
  });

  it('combines a host opener with the pane navigation predicate', () => {
    const captured: SenderValue[] = [];
    const hostOpen = vi.fn() as SenderSessionOpener;
    hostOpen.canOpen = () => true;
    const canOpenSender = vi.fn(() => false);
    const request: OpenSessionRequest = { sessionId: 'caller-1' };
    const container = render(
      <I18nProvider language="en">
        <Host
          currentSessionSummary={{ sessionId: 'self' }}
          onOpenSession={hostOpen}
          canOpenSender={canOpenSender}
          onValue={(value) => captured.push(value)}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller-1',
              workspaceCwd: '/work/projA',
              title: 'Caller',
            }}
          />
        </Host>
      </I18nProvider>,
    );
    const pill = container.querySelector('[data-web-shell-user-sent-from]');
    expect(pill?.tagName).toBe('DIV');
    act(() => (pill as HTMLElement | null)?.click());
    const value = captured[captured.length - 1];
    expect(value?.onOpenSession?.canOpen?.(request)).toBe(false);
    value?.onOpenSession?.(request);
    expect(canOpenSender).toHaveBeenCalledWith(request, undefined, true);
    expect(hostOpen).not.toHaveBeenCalled();
  });

  it('keeps a daemon-link caller static through the real gate once the parent lineage resolves', () => {
    const workspaces = [
      { cwd: '/work/projA', primary: true, trusted: true },
    ] as never;
    const connection = {
      sessionId: 'self',
      workspaceCwd: '/work/projA',
    } as never;
    const summary = {
      sessionId: 'self',
      parentSessionId: 'daemon-link:grant-1:caller-1',
    };
    const captured: SenderValue[] = [];
    const openSessionPanel = vi.fn();
    const container = render(
      <I18nProvider language="en">
        <Host
          currentSessionSummary={summary}
          openSessionPanel={openSessionPanel}
          canOpenSender={createSenderNavigationGate(
            summary as never,
            workspaces,
            undefined,
            connection,
            undefined,
          )}
          onValue={(value) => captured.push(value)}
        >
          <UserMessage
            content="look"
            sentFrom={{
              type: 'source',
              sessionId: 'caller-1',
              workspaceCwd: '/work/projA',
              title: 'Caller',
            }}
          />
        </Host>
      </I18nProvider>,
    );
    const pill = container.querySelector('[data-web-shell-user-sent-from]');
    expect(pill?.tagName).toBe('DIV');
    act(() => (pill as HTMLElement | null)?.click());
    expect(openSessionPanel).not.toHaveBeenCalled();
  });
});
