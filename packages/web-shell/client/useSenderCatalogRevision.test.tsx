// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const fakeCatalog = vi.hoisted(() => {
  let revision = 0;
  const listeners = new Set<() => void>();
  return {
    subscribeCatalog: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    getCatalogRevision: vi.fn(() => revision),
    bump() {
      revision += 1;
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
    reset() {
      revision = 0;
      listeners.clear();
    },
  };
});

vi.mock('./session-catalog/session-catalog-store', () => ({
  getSessionCatalogStore: () => fakeCatalog,
}));

import { useSenderCatalogRevision } from './useSenderCatalogRevision';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Probe({
  client,
  onValue,
}: {
  client: never;
  onValue: (revision: number) => void;
}) {
  const revision = useSenderCatalogRevision(client);
  onValue(revision);
  return null;
}

let mounted: { root: Root; container: HTMLElement } | undefined;

describe('useSenderCatalogRevision', () => {
  afterEach(() => {
    if (mounted) {
      act(() => mounted!.root.unmount());
      mounted.container.remove();
      mounted = undefined;
    }
    fakeCatalog.reset();
    fakeCatalog.subscribeCatalog.mockClear();
    fakeCatalog.getCatalogRevision.mockClear();
  });

  it('advances when the catalog store notifies a revision change', () => {
    const captured: number[] = [];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted = { root, container };
    act(() => {
      root.render(
        <Probe
          client={{} as never}
          onValue={(value) => captured.push(value)}
        />,
      );
    });
    expect(captured[captured.length - 1]).toBe(0);
    expect(fakeCatalog.subscribeCatalog).toHaveBeenCalledOnce();

    act(() => fakeCatalog.bump());
    expect(captured[captured.length - 1]).toBe(1);

    act(() => root.unmount());
    mounted = undefined;
    container.remove();
    expect(fakeCatalog.listenerCount()).toBe(0);
  });

  it('stays at zero without a client', () => {
    const captured: number[] = [];
    render(
      <Probe
        client={undefined as never}
        onValue={(value) => captured.push(value)}
      />,
    );
    expect(captured[captured.length - 1]).toBe(0);
    expect(fakeCatalog.subscribeCatalog).not.toHaveBeenCalled();
  });
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted = { root, container };
  return container;
}
