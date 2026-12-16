// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  MessageSenderProvider,
  useMessageSender,
  useMessageSenderContextValue,
} from './messageSenderContext';
import type { OpenSessionRequest } from './subagentDetailsContext';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type SenderValue = ReturnType<typeof useMessageSender>;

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
}: {
  peekSenderTitle?: (
    client: never,
    sessionId: string,
    workspaceCwd: string,
  ) => { displayName?: string } | undefined;
  openSessionPanel?: (task: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
  onValue: (value: SenderValue) => void;
  currentSessionSummary?: { sessionId?: string; parentSessionId?: string };
}) {
  const value = useMessageSenderContextValue({
    currentSessionSummary,
    sessionId: 'self',
    workspaceCwd: '/work/projA',
    client: {} as never,
    peekSenderTitle: peekSenderTitle as never,
    openSessionPanel,
  });
  return (
    <MessageSenderProvider value={value}>
      <Probe onValue={onValue} />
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
});
