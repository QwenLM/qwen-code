// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Invoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

function installDesktop(invoke: Invoke): void {
  (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
}

describe('desktop shell state', () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    window.sessionStorage.clear();
    // The desktop boot URL carries this beside `token=`; the shell passes it on
    // every shell_state_* call.
    window.history.replaceState(null, '', '/#token=secret&shell=launch-nonce');
    delete (window as { __TAURI__?: unknown }).__TAURI__;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as { __TAURI__?: unknown }).__TAURI__;
    window.history.replaceState(null, '', '/');
  });

  it('migrates the current origin catalog into the desktop store', async () => {
    const invoke = vi.fn(
      async (command: string): Promise<unknown> =>
        command === 'shell_state_read' ? null : undefined,
    );
    installDesktop(invoke);
    window.localStorage.setItem(
      'qwen-remote-connections',
      '["https://remote.example"]',
    );

    const { hydrateShellState, readShellState } = await import('./shell-state');
    await hydrateShellState();

    expect(readShellState('qwen-remote-connections')).toBe(
      '["https://remote.example"]',
    );
    expect(window.localStorage.getItem('qwen-remote-connections')).toBeNull();
    expect(invoke).toHaveBeenCalledWith('shell_state_write', {
      key: 'qwen-remote-connections',
      value: '["https://remote.example"]',
      nonce: 'launch-nonce',
    });
  });

  it('drops the page origin from a migrated workspace-host catalog', async () => {
    const invoke = vi.fn(
      async (command: string): Promise<unknown> =>
        command === 'shell_state_read' ? null : undefined,
    );
    installDesktop(invoke);
    // A pre-PR launch saved the local daemon under the page origin; persisting
    // it would add a host on an ephemeral loopback port that never comes back.
    window.localStorage.setItem(
      'qwen-workspace-hosts',
      JSON.stringify([
        {
          origin: window.location.origin,
          workspaces: [{ id: 'local', cwd: '/repo' }],
        },
        { origin: 'https://remote.example', workspaces: [] },
      ]),
    );

    const { hydrateShellState, readShellState } = await import('./shell-state');
    await hydrateShellState();

    const remoteOnly = '[{"origin":"https://remote.example","workspaces":[]}]';
    expect(readShellState('qwen-workspace-hosts')).toBe(remoteOnly);
    expect(window.localStorage.getItem('qwen-workspace-hosts')).toBeNull();
    expect(invoke).toHaveBeenCalledWith('shell_state_write', {
      key: 'qwen-workspace-hosts',
      value: remoteOnly,
      nonce: 'launch-nonce',
    });
  });

  it('writes nothing when the migrated catalog holds only the page origin', async () => {
    const invoke = vi.fn(
      async (command: string): Promise<unknown> =>
        command === 'shell_state_read' ? null : undefined,
    );
    installDesktop(invoke);
    window.localStorage.setItem(
      'qwen-workspace-hosts',
      JSON.stringify([{ origin: window.location.origin, workspaces: [] }]),
    );

    const { hydrateShellState, readShellState } = await import('./shell-state');
    await hydrateShellState();

    expect(readShellState('qwen-workspace-hosts')).toBeNull();
    expect(window.localStorage.getItem('qwen-workspace-hosts')).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(
      'shell_state_write',
      expect.objectContaining({ key: 'qwen-workspace-hosts' }),
    );
  });

  it('never replaces a native catalog after a failed read, even when another key works', async () => {
    const invoke = vi.fn<Invoke>(async (command, args) => {
      if (
        command === 'shell_state_read' &&
        args?.key === 'qwen-remote-connections'
      )
        throw Error('unavailable');
      return null;
    });
    installDesktop(invoke);
    const { hydrateShellState, writeShellState, readShellState } = await import(
      './shell-state'
    );
    await hydrateShellState();
    writeShellState('qwen-remote-connections', '["https://b.example"]');
    writeShellState('qwen-workspace-hosts', '[]');
    expect(readShellState('qwen-remote-connections')).toBe(
      '["https://b.example"]',
    );
    expect(
      invoke.mock.calls.filter(([command]) => command === 'shell_state_write'),
    ).toEqual([
      [
        'shell_state_write',
        { key: 'qwen-workspace-hosts', value: '[]', nonce: 'launch-nonce' },
      ],
    ]);
  });

  it('retries a transient read before adding a connection', async () => {
    const invoke = vi
      .fn<Invoke>(async (_command, args) =>
        args?.key === 'qwen-remote-connections'
          ? '["https://a.example"]'
          : null,
      )
      .mockRejectedValueOnce(Error('transient'));
    installDesktop(invoke);
    const { hydrateShellState } = await import('./shell-state');
    await hydrateShellState();
    const { rememberRemoteConnection } = await import('./remote-connections');
    rememberRemoteConnection('https://b.example');
    expect(invoke).toHaveBeenCalledWith(
      'shell_state_write',
      expect.objectContaining({
        value: '["https://a.example","https://b.example"]',
      }),
    );
  });

  it('ignores stale local data even if storage cleanup fails', async () => {
    const key = 'qwen-remote-connections';
    window.localStorage.setItem(key, '["https://a.example"]');
    const invoke = vi.fn<Invoke>(async (_command, args) =>
      args?.key === key ? '["https://a.example","https://b.example"]' : null,
    );
    installDesktop(invoke);
    const cleanup = vi
      .spyOn(Object.getPrototypeOf(window.localStorage), 'removeItem')
      .mockImplementation(() => {
        throw Error('storage unavailable');
      });
    try {
      const { hydrateShellState, readShellState } = await import(
        './shell-state'
      );
      await hydrateShellState();
      expect(readShellState(key)).toBe(
        '["https://a.example","https://b.example"]',
      );
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      cleanup.mockRestore();
    }
  });

  it('orders writes across a failed attempt and its retry', async () => {
    const attempts: unknown[] = [];
    let fail!: (error: Error) => void;
    installDesktop(async (command, args) => {
      if (command === 'shell_state_read') return null;
      attempts.push(args?.value);
      if (attempts.length === 1)
        return new Promise((_resolve, reject) => {
          fail = reject;
        });
      return undefined;
    });
    const { hydrateShellState, writeShellState } = await import(
      './shell-state'
    );
    await hydrateShellState();
    writeShellState('qwen-remote-connections', '["https://a.example"]');
    writeShellState('qwen-remote-connections', '[]');
    expect(attempts).toEqual(['["https://a.example"]']);
    fail(Error('transient'));
    await vi.waitFor(() =>
      expect(attempts).toEqual([
        '["https://a.example"]',
        '["https://a.example"]',
        '[]',
      ]),
    );
    expect(window.localStorage.length).toBe(0);
  });

  it('retains legacy data if migration fails', async () => {
    const key = 'qwen-remote-connections';
    window.localStorage.setItem(key, '["https://a.example"]');
    installDesktop(async (command) => {
      if (command === 'shell_state_read') return null;
      throw Error('write failed');
    });
    const { hydrateShellState, readShellState } = await import('./shell-state');
    await hydrateShellState();
    expect(readShellState(key)).toBe('["https://a.example"]');
    expect(window.localStorage.getItem(key)).toBe('["https://a.example"]');
  });

  it('writes through to the desktop store after hydration', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null);
    installDesktop(invoke);

    const { hydrateShellState, readShellState, writeShellState } = await import(
      './shell-state'
    );
    await hydrateShellState();
    writeShellState('qwen-workspace-hosts', '[]');

    expect(readShellState('qwen-workspace-hosts')).toBe('[]');
    expect(invoke).toHaveBeenCalledWith('shell_state_write', {
      key: 'qwen-workspace-hosts',
      value: '[]',
      nonce: 'launch-nonce',
    });
  });

  it('sends the launch nonce with every shell-state call', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null);
    installDesktop(invoke);

    const { hydrateShellState } = await import('./shell-state');
    await hydrateShellState();

    expect(invoke).toHaveBeenCalledWith('shell_state_read', {
      key: 'qwen-remote-connections',
      nonce: 'launch-nonce',
    });
    expect(invoke).toHaveBeenCalledWith('shell_state_read', {
      key: 'qwen-workspace-hosts',
      nonce: 'launch-nonce',
    });
  });

  it('keeps the launch nonce across a reload that drops the fragment', async () => {
    const invoke = vi.fn(async (): Promise<unknown> => null);
    installDesktop(invoke);
    const first = await import('./shell-state');
    await first.hydrateShellState();

    // An in-app navigation can land on a URL without the fragment; this
    // origin's session storage still holds the value.
    vi.resetModules();
    window.history.replaceState(null, '', '/');
    invoke.mockClear();

    const second = await import('./shell-state');
    await second.hydrateShellState();

    expect(invoke).toHaveBeenCalledWith('shell_state_read', {
      key: 'qwen-remote-connections',
      nonce: 'launch-nonce',
    });
  });

  it('removes the launch nonce from the URL once it is read', async () => {
    // A sandboxed `srcdoc` frame inherits this document's base URL — fragment
    // included — so a nonce left there is readable by the frames it excludes.
    window.history.replaceState(
      null,
      '',
      '/?keep=1#token=secret&shell=launch-nonce',
    );
    const invoke = vi.fn(async (): Promise<unknown> => null);
    installDesktop(invoke);

    const { hydrateShellState } = await import('./shell-state');
    await hydrateShellState();

    expect(window.location.hash).not.toContain('shell=');
    // Only the nonce is dropped; the token strip stays the daemon's business.
    expect(window.location.hash).toContain('token=secret');
    expect(window.location.search).toBe('?keep=1');
    // The strip runs after the capture: the calls still carry the boot nonce.
    expect(invoke).toHaveBeenCalledWith('shell_state_read', {
      key: 'qwen-remote-connections',
      nonce: 'launch-nonce',
    });
  });

  it('feeds the saved-connection catalog from the desktop store', async () => {
    const invoke = vi.fn(
      async (command: string, args?: Record<string, unknown>) => {
        if (command !== 'shell_state_read') return undefined;
        return args?.['key'] === 'qwen-remote-connections'
          ? '["https://native.example"]'
          : null;
      },
    );
    installDesktop(invoke);

    const { hydrateShellState } = await import('./shell-state');
    await hydrateShellState();
    const { readRemoteConnections } = await import('./remote-connections');

    expect(readRemoteConnections()).toEqual(['https://native.example']);
  });

  it('feeds the workspace-host catalog from the desktop store', async () => {
    const invoke = vi.fn(
      async (command: string, args?: Record<string, unknown>) => {
        if (command !== 'shell_state_read') return undefined;
        return args?.['key'] === 'qwen-workspace-hosts'
          ? '[{"origin":"https://native.example","workspaces":[{"id":"w1","cwd":"/srv/repo"}]}]'
          : null;
      },
    );
    installDesktop(invoke);

    const { hydrateShellState } = await import('./shell-state');
    await hydrateShellState();
    const { readWorkspaceHosts } = await import('./workspace-hosts');

    expect(readWorkspaceHosts()).toEqual([
      {
        origin: 'https://native.example',
        workspaces: [{ id: 'w1', cwd: '/srv/repo' }],
      },
    ]);
  });

  it('keeps nested previews on browser storage without invoking desktop state', async () => {
    const invoke = vi.fn();
    installDesktop(invoke);
    vi.stubGlobal('top', {});
    const { hydrateShellState, readShellState, writeShellState } = await import(
      './shell-state'
    );
    await hydrateShellState();
    writeShellState('qwen-remote-connections', '[]');
    expect(invoke).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('qwen-remote-connections')).toBe('[]');
    expect(readShellState('qwen-remote-connections')).toBe('[]');
  });

  it('keeps localStorage as the browser store', async () => {
    const { hydrateShellState, readShellState, writeShellState } = await import(
      './shell-state'
    );

    await hydrateShellState();
    writeShellState('qwen-remote-connections', '["https://remote.example"]');

    expect(window.localStorage.length).toBe(1);
    expect(window.sessionStorage.length).toBe(0);
    expect(window.location.hash).toBe('#token=secret&shell=launch-nonce');
    expect(window.localStorage.getItem('qwen-remote-connections')).toBe(
      '["https://remote.example"]',
    );
    expect(readShellState('qwen-remote-connections')).toBe(
      '["https://remote.example"]',
    );
  });

  it('keeps the shell-state key list in sync with the Rust allowlist', async () => {
    const rustPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../desktop/src-tauri/src/desktop_state.rs',
    );
    const rust = readFileSync(rustPath, 'utf8');
    const { SHELL_STATE_KEYS } = await import('./shell-state');
    const keys = [
      ...rust.matchAll(
        /pub const (?:REMOTE_CONNECTIONS|WORKSPACE_HOSTS)_KEY: &str = "([^"]+)"/g,
      ),
    ].map(([, key]) => key);
    expect(keys.sort()).toEqual([...SHELL_STATE_KEYS].sort());
  });

  it('reads the fragment key the desktop boot URL writes', async () => {
    const runtimePath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../desktop/src-tauri/src/runtime.rs',
    );
    const runtime = readFileSync(runtimePath, 'utf8');
    // The Rust side owns the spelling; the read above must match it.
    expect(runtime).toContain('"token={}&shell={}"');

    window.history.replaceState(null, '', '/#shell=from-boot');
    const invoke = vi.fn(async (): Promise<unknown> => null);
    installDesktop(invoke);

    const { hydrateShellState } = await import('./shell-state');
    await hydrateShellState();

    expect(invoke).toHaveBeenCalledWith('shell_state_read', {
      key: 'qwen-remote-connections',
      nonce: 'from-boot',
    });
  });
});
