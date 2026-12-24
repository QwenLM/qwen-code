// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { SourcesSection, type SourcesState } from './SourcesSection';
import {
  SessionSourceNavigation,
  sessionSourceNavigation,
  type HostSessionSourceOpener,
} from '../sources/session-source-navigation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  window.history.replaceState({}, '', '/');
});

function supportedState(): SourcesState {
  return {
    supported: true,
    sources: [],
    owner: { isCurrent: () => true },
    revision: 1,
    hydrated: true,
    loading: false,
    error: null,
    refresh: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
  };
}

function mount(): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SourcesSection state={supportedState()} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('SourcesSection add-source button', () => {
  it('is hidden by default', () => {
    const el = mount();
    expect(el.querySelector('button[aria-label="Add source"]')).toBeNull();
  });

  it('appears when the addSource URL parameter is set', () => {
    window.history.replaceState({}, '', '/?addSource=1');
    const el = mount();
    expect(el.querySelector('button[aria-label="Add source"]')).not.toBeNull();
  });
});

describe('delegated sessions in Sources', () => {
  const local = {
    type: 'session',
    scope: 'local',
    sessionId: 'child',
    workspaceCwd: '/a & b',
  } as const;
  const remote = {
    type: 'session',
    scope: 'remote',
    sessionId: 'other',
    daemonLink: 'build',
    workspaceId: 'ws',
    workspaceGeneration: 'gen',
  } as const;
  const external = {
    type: 'session',
    scope: 'external',
    sessionId: 'shared',
    targetKey: 'host-ref',
  } as const;

  function render(locked?: string, resolve?: HostSessionSourceOpener) {
    const state = supportedState();
    state.sources = [local, remote, external].map((locator) => ({
      id: locator.sessionId,
      title: locator.scope,
      kind: 'session',
      locator,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const onOpen = vi.fn();
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SessionSourceNavigation.Provider
            value={sessionSourceNavigation(
              'parent',
              state.owner,
              locked,
              resolve,
            )}
          >
            <SourcesSection state={state} onOpen={onOpen} />
          </SessionSourceNavigation.Provider>
        </I18nProvider>,
      ),
    );
    return {
      button: (name: string) =>
        container!.querySelector<HTMLButtonElement>(
          `button[aria-label^="${name}"]`,
        ),
      onOpen,
      state,
    };
  }

  it('opens local and linked sessions through their respective events and leaves external entries inactive', () => {
    const { button, onOpen, state } = render();
    const events: unknown[] = [];
    const receive = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener('qwen:open-session', receive, { once: true });
    window.addEventListener('qwen:open-remote-session', receive, {
      once: true,
    });
    button('Open session local')!.click();
    button('Open session remote')!.click();
    expect(events).toEqual([
      { sessionId: 'child', workspaceCwd: '/a & b', source: 'session-link' },
      {
        sessionId: 'other',
        daemonLink: 'build',
        workspaceId: 'ws',
        workspaceGeneration: 'gen',
      },
    ]);
    expect(button('Open session external')).toBeNull();
    expect(container!.textContent).toContain('Display only');
    expect(container!.innerHTML).not.toContain('host-ref');
    button('Source details remote')!.click();
    expect(onOpen).toHaveBeenCalledWith(state.sources[1]);
  });

  it('honors workspace locks and delegates external access to the host while the parent is current', () => {
    const open = vi.fn();
    const { button, state } = render(
      '/parent',
      ({ parentSessionId, locator }) =>
        parentSessionId === 'parent' &&
        locator.scope === 'external' &&
        locator.targetKey === 'host-ref'
          ? open
          : undefined,
    );
    expect(button('Open session local')).toBeNull();
    button('Open session external')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    state.owner.isCurrent = () => false;
    button('Open session external')!.click();
    expect(open).toHaveBeenCalledTimes(1);
  });
});
