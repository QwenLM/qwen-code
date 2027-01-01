// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  SESSION_PR_REFRESH_FEATURE,
  useSessionPrRefreshFactory,
  type SessionPrWorkspaceScope,
} from './session-pr-refresh';

type Session = { sessionId: string; workspaceCwd?: string };

const session: Session = { sessionId: 's1', workspaceCwd: '/repo/a' };
const refreshable: SessionPrWorkspaceScope = {
  kind: 'primary',
  cwd: '/repo/a',
};
const unrefreshable: SessionPrWorkspaceScope = {
  kind: 'unknown',
  cwd: '/repo/a',
};
const binding: DaemonSessionPrInfo = {
  number: 42,
  url: 'https://github.com/o/r/pull/42',
  state: 'open',
};

function makeClient() {
  const refreshSessionPr = vi.fn(async () => binding);
  return {
    client: { workspaceByCwd: vi.fn(() => ({ refreshSessionPr })) },
    refreshSessionPr,
  };
}

// Every input except the one under test keeps a stable identity across
// rerenders: a fresh array or mock in the render callback would rebuild the
// memo on its own and mask a dropped dependency.
const stableFeatures: readonly string[] = [SESSION_PR_REFRESH_FEATURE];
const stableResolveScope = () => refreshable;

afterEach(() => {
  cleanup();
});

describe('useSessionPrRefreshFactory memo dependencies', () => {
  it('rebuilds the factory when resolveScope changes', () => {
    const { client } = makeClient();
    const refreshWorkspace = vi.fn();
    const { result, rerender } = renderHook(
      (props: {
        resolveScope: (session: Session) => SessionPrWorkspaceScope;
      }) =>
        useSessionPrRefreshFactory({
          resolveScope: props.resolveScope,
          features: stableFeatures,
          client,
          refreshWorkspace,
        }),
      { initialProps: { resolveScope: stableResolveScope } },
    );
    expect(result.current(session)).toBeDefined();

    // The sidebar's resolver is a useCallback whose identity flips when the
    // workspace catalog arrives; a stale resolver would keep resolving the old
    // scope and silently drop refresh for non-primary workspaces.
    rerender({ resolveScope: () => unrefreshable });
    expect(result.current(session)).toBeUndefined();
  });

  it('rebuilds the factory when features changes', () => {
    const { client } = makeClient();
    const refreshWorkspace = vi.fn();
    const { result, rerender } = renderHook(
      (props: { features: readonly string[] }) =>
        useSessionPrRefreshFactory({
          resolveScope: stableResolveScope,
          features: props.features,
          client,
          refreshWorkspace,
        }),
      { initialProps: { features: [] as readonly string[] } },
    );
    expect(result.current(session)).toBeUndefined();

    rerender({ features: stableFeatures });
    expect(result.current(session)).toBeDefined();
  });

  it('rebuilds the factory when client changes', async () => {
    const first = makeClient();
    const second = makeClient();
    const refreshWorkspace = vi.fn();
    const { result, rerender } = renderHook(
      (props: { client: ReturnType<typeof makeClient>['client'] }) =>
        useSessionPrRefreshFactory({
          resolveScope: stableResolveScope,
          features: stableFeatures,
          client: props.client,
          refreshWorkspace,
        }),
      { initialProps: { client: first.client } },
    );
    rerender({ client: second.client });

    await result.current(session)!(binding);
    expect(second.refreshSessionPr).toHaveBeenCalledWith('s1', 42);
    expect(first.refreshSessionPr).not.toHaveBeenCalled();
  });

  it('rebuilds the factory when refreshWorkspace changes', async () => {
    const { client } = makeClient();
    const firstRefresh = vi.fn();
    const secondRefresh = vi.fn();
    const { result, rerender } = renderHook(
      (props: { refreshWorkspace: (cwd: string) => void }) =>
        useSessionPrRefreshFactory({
          resolveScope: stableResolveScope,
          features: stableFeatures,
          client,
          refreshWorkspace: props.refreshWorkspace,
        }),
      { initialProps: { refreshWorkspace: firstRefresh } },
    );
    rerender({ refreshWorkspace: secondRefresh });

    await result.current(session)!(binding);
    expect(secondRefresh).toHaveBeenCalledWith('/repo/a');
    expect(firstRefresh).not.toHaveBeenCalled();
  });

  it('keeps the same factory while all four inputs keep their identity', () => {
    const { client } = makeClient();
    const props = {
      resolveScope: stableResolveScope,
      features: stableFeatures,
      client,
      refreshWorkspace: vi.fn(),
    };
    const { result, rerender } = renderHook(
      (p: typeof props) => useSessionPrRefreshFactory(p),
      { initialProps: props },
    );
    const firstFactory = result.current;
    rerender(props);
    expect(result.current).toBe(firstFactory);
  });
});
