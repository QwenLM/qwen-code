// @vitest-environment jsdom
import { hydrateShellState } from './shell-state';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetRemoteConnection,
  formatOriginHost,
  isRemoteConnectionKnown,
  readRemoteConnections,
  rememberRemoteConnection,
} from './remote-connections';
import { readWorkspaceHosts, rememberWorkspaceHost } from './workspace-hosts';

describe('remote connections', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('remembers normalized remote origins without duplicates', () => {
    rememberRemoteConnection('https://remote.example');
    rememberRemoteConnection('https://remote.example');

    expect(readRemoteConnections()).toEqual(['https://remote.example']);
    expect(isRemoteConnectionKnown('https://remote.example')).toBe(true);
  });

  it('does not catalog this computer or invalid addresses', () => {
    rememberRemoteConnection(window.location.origin);
    rememberRemoteConnection('not a daemon');

    expect(readRemoteConnections()).toEqual([]);
  });

  it('filters malformed stored values', () => {
    window.localStorage.setItem(
      'qwen-remote-connections',
      JSON.stringify([
        'https://remote.example',
        'https://remote.example/path',
        42,
      ]),
    );

    expect(readRemoteConnections()).toEqual(['https://remote.example']);
  });

  it('keeps a saved origin the view hides as this launch', () => {
    window.localStorage.setItem(
      'qwen-remote-connections',
      JSON.stringify([window.location.origin, 'https://two.example']),
    );

    expect(readRemoteConnections()).toEqual(['https://two.example']);

    // The dialog renders this return value, so it must stay the filtered view:
    // the stored entry above is a saved connection, not a host to act on.
    expect(forgetRemoteConnection('https://two.example')).toEqual([]);

    // The page origin is hidden from the list this launch shows, but it is a
    // saved connection: persisting the hidden view would delete it for good,
    // and the read path would then have no row left to re-add it from.
    expect(window.localStorage.getItem('qwen-remote-connections')).toBe(
      JSON.stringify([window.location.origin]),
    );

    rememberRemoteConnection('https://three.example');

    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-remote-connections') ?? '[]',
      ),
    ).toEqual([window.location.origin, 'https://three.example']);
  });

  it('persists a saved connection through the desktop store without the page origin', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    try {
      await hydrateShellState();
      invoke.mockClear();
      rememberRemoteConnection(window.location.origin);
      expect(invoke).not.toHaveBeenCalled();

      rememberRemoteConnection('https://remote.example');

      expect(readRemoteConnections()).toEqual(['https://remote.example']);
      expect(invoke).toHaveBeenCalledWith('shell_state_write', {
        key: 'qwen-remote-connections',
        value: JSON.stringify(['https://remote.example']),
        nonce: expect.any(String),
      });
    } finally {
      delete (window as { __TAURI__?: unknown }).__TAURI__;
    }
  });

  it('keeps an invalid display origin from breaking render paths', () => {
    expect(formatOriginHost('//remote.example')).toBe('//remote.example');
  });

  it('forgets a connection', () => {
    rememberRemoteConnection('https://one.example');
    rememberRemoteConnection('https://two.example');

    expect(forgetRemoteConnection('https://one.example')).toEqual([
      'https://two.example',
    ]);
    expect(isRemoteConnectionKnown('https://one.example')).toBe(false);
  });

  it('forgetting a connection also clears its workspace catalog, token, and notifies listeners', () => {
    rememberRemoteConnection('https://one.example');
    rememberWorkspaceHost('https://one.example', [
      { id: 'ws-1', cwd: '/repo/one' },
    ]);
    rememberWorkspaceHost('https://two.example', [
      { id: 'ws-2', cwd: '/repo/two' },
    ]);
    window.sessionStorage.setItem(
      'qwen-daemon-token:https://one.example',
      'tok-one',
    );
    const events: string[] = [];
    window.addEventListener('qwen-remote-connections', () =>
      events.push('connections'),
    );
    window.addEventListener('qwen-workspace-hosts', () =>
      events.push('workspace-hosts'),
    );

    forgetRemoteConnection('https://one.example');

    // The fan-out group unions both catalogs, so a removal must clear both —
    // otherwise the host would stay listed in the same tab.
    expect(readRemoteConnections()).toEqual([]);
    expect(
      readWorkspaceHosts().find(
        (host) => host.origin === 'https://one.example',
      ),
    ).toBeUndefined();
    expect(
      readWorkspaceHosts().find((host) => host.origin === 'https://two.example')
        ?.workspaces[0]?.cwd,
    ).toBe('/repo/two');
    expect(
      window.sessionStorage.getItem('qwen-daemon-token:https://one.example'),
    ).toBeNull();
    expect(events).toContain('connections');
    expect(events).toContain('workspace-hosts');
  });
});
