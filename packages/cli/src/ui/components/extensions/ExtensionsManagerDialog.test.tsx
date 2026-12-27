/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { render } from 'ink-testing-library';
import { Box, render as inkRender } from 'ink';
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { waitFor } from '@testing-library/react';
import { ExtensionsManagerDialog } from './ExtensionsManagerDialog.js';
import { EXTENSIONS_TABS } from './types.js';
import { UIStateContext } from '../../contexts/UIStateContext.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { ShellFocusContext } from '../../contexts/ShellFocusContext.js';
import { DialogSizeProvider } from '../../contexts/DialogSizeContext.js';
import { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { UIState } from '../../contexts/UIStateContext.js';
import type {
  Config,
  Extension,
  DiscoveredPlugin,
  ExtensionSource,
} from '@qwen-code/qwen-code-core';
import { mcpServerRequiresOAuth } from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import {
  ExtensionUpdateState,
  type ExtensionUpdateAction,
  type ExtensionUpdateDisplayState,
} from '../../state/extensions.js';

const mockCheckForExtensionUpdate = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/extension/github.js', () => ({
  checkForExtensionUpdate: mockCheckForExtensionUpdate,
}));

// The Installed tab reads real user/workspace settings from disk when MCP
// servers exist; stub loadSettings to keep these tests hermetic.
vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: vi.fn(() => ({
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    })),
  };
});

const mockExtension = (name: string, isActive = true): Extension =>
  ({
    id: name,
    name,
    version: '1.0.0',
    path: `/home/user/.qwen/extensions/${name}`,
    isActive,
    installMetadata: { type: 'git', source: `github:user/${name}` },
    mcpServers: {},
    commands: [],
    skills: [],
    agents: [],
    resolvedSettings: [],
    config: {},
    contextFiles: [],
  }) as unknown as Extension;

interface ManagerOverrides {
  extensions?: Extension[];
  discovered?: DiscoveredPlugin[];
  sources?: ExtensionSource[];
  favorites?: string[];
  scopes?: Record<string, string>;
}

const createManager = (o: ManagerOverrides = {}) => {
  const extensions = o.extensions ?? [];
  return {
    refreshCache: vi.fn().mockResolvedValue(undefined),
    getLoadedExtensions: vi.fn(() => extensions),
    getFavorites: vi.fn(() => o.favorites ?? []),
    getExtensionScopes: vi.fn(() => o.scopes ?? {}),
    isFavorite: vi.fn((name: string) => (o.favorites ?? []).includes(name)),
    getExtensionScope: vi.fn((name: string) => o.scopes?.[name] ?? 'user'),
    getSources: vi.fn(() => o.sources ?? []),
    discoverPlugins: vi.fn().mockResolvedValue(o.discovered ?? []),
    toggleFavorite: vi.fn(() => true),
    setExtensionScope: vi.fn(),
    getDisabledMcpServers: vi.fn(() => []),
    setMcpServerDisabled: vi.fn(),
    enableExtension: vi.fn().mockResolvedValue(undefined),
    disableExtension: vi.fn().mockResolvedValue(undefined),
    uninstallExtension: vi.fn().mockResolvedValue(undefined),
    checkForAllExtensionUpdates: vi.fn().mockResolvedValue(undefined),
    updateExtension: vi.fn().mockResolvedValue(undefined),
    addSource: vi.fn(),
    removeSource: vi.fn(() => true),
    loadSource: vi.fn().mockResolvedValue(null),
  };
};

const createConfig = (
  manager: ReturnType<typeof createManager>,
  overrides: { mcpServers?: Record<string, unknown> } = {},
): Config =>
  ({
    getExtensionManager: () => manager,
    getMcpServers: () => overrides.mcpServers ?? {},
    getToolRegistry: () => undefined,
    getPromptRegistry: () => undefined,
    getResourceRegistry: () => undefined,
    isMcpServerDisabled: () => false,
    getExcludedMcpServers: () => [],
    setExcludedMcpServers: vi.fn(),
  }) as unknown as Config;

const createUIState = (
  extensionsUpdateState = new Map<string, ExtensionUpdateDisplayState>(),
  dispatchExtensionStateUpdate: (
    action: ExtensionUpdateAction,
  ) => void = vi.fn(),
): UIState =>
  ({
    extensionsUpdateState,
    // The dialog reaches the app's update-state reducer through the command
    // context it already gets on the UI state (the same route ExtensionsList
    // uses to read the config).
    commandContext: { ui: { dispatchExtensionStateUpdate } },
  }) as unknown as UIState;

const mockSettings = new LoadedSettings(
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  { path: '', settings: {}, originalSettings: {} },
  true,
  new Set(),
);

const renderDialog = (
  config: Config,
  opts: {
    onClose?: () => void;
    initialTab?: (typeof EXTENSIONS_TABS)[keyof typeof EXTENSIONS_TABS];
    uiState?: UIState;
    bounds?: { columns: number; rows: number };
  } = {},
) =>
  render(
    <SettingsContext.Provider value={mockSettings}>
      <ShellFocusContext.Provider value={true}>
        <UIStateContext.Provider value={opts.uiState ?? createUIState()}>
          <KeypressProvider kittyProtocolEnabled={false}>
            <DialogSizeProvider value={opts.bounds ?? null}>
              <Box
                flexDirection="column"
                width={opts.bounds?.columns}
                maxHeight={opts.bounds?.rows}
                overflow={opts.bounds ? 'hidden' : undefined}
              >
                <ExtensionsManagerDialog
                  onClose={opts.onClose ?? vi.fn()}
                  config={config}
                  initialTab={opts.initialTab}
                />
              </Box>
            </DialogSizeProvider>
          </KeypressProvider>
        </UIStateContext.Provider>
      </ShellFocusContext.Provider>
    </SettingsContext.Provider>,
  );

const stripAnsi = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/\u001b\[[0-9;]*m/g, '');

// ink-testing-library hard-codes an 80/100-column buffer, which is too narrow
// to reproduce wide-terminal layout bugs. Render through ink directly with a
// custom wide stdout so the dialog lays out at the requested width.
const renderWide = (config: Config, columns: number) => {
  let lastFrame = '';
  const stdout = Object.assign(new EventEmitter(), {
    columns,
    rows: 50,
    write: (frame: string) => {
      lastFrame = frame;
    },
  });
  const stderr = Object.assign(new EventEmitter(), {
    columns,
    rows: 50,
    write: () => {},
  });
  // A TTY-like stdin so KeypressProvider can enable raw mode (ink-testing-
  // library supplies one; ink's real render against a custom stdout does not).
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: () => {},
    setEncoding: () => {},
    resume: () => {},
    pause: () => {},
    ref: () => {},
    unref: () => {},
    read: () => null,
  });
  const instance = inkRender(
    <SettingsContext.Provider value={mockSettings}>
      <ShellFocusContext.Provider value={true}>
        <UIStateContext.Provider value={createUIState()}>
          <KeypressProvider kittyProtocolEnabled={false}>
            <ExtensionsManagerDialog onClose={vi.fn()} config={config} />
          </KeypressProvider>
        </UIStateContext.Provider>
      </ShellFocusContext.Provider>
    </SettingsContext.Provider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      // debug:true makes ink write the full frame synchronously (as
      // ink-testing-library does) instead of throttled cursor-diff output.
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );
  return { lastFrame: () => lastFrame, unmount: instance.unmount };
};

describe('ExtensionsManagerDialog (tabbed)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ExtensionUpdateState.UP_TO_DATE,
    ExtensionUpdateState.UPDATE_AVAILABLE,
  ])(
    'clears the Git credential hint in the list and detail after a recheck returns %s',
    async (state) => {
      mockCheckForExtensionUpdate.mockResolvedValueOnce(state);
      const manager = createManager({ extensions: [mockExtension('alpha')] });
      const updates = new Map<string, ExtensionUpdateDisplayState>([
        ['alpha', 'git_credentials_required'],
      ]);
      const dispatch = vi.fn((action: ExtensionUpdateAction) => {
        if (action.type === 'SET_STATE') {
          updates.set(action.payload.name, action.payload.state);
        }
      });
      const { lastFrame, stdin } = renderDialog(createConfig(manager), {
        uiState: createUIState(updates, dispatch),
      });
      const hint = 'Check your Git credentials and retry the update.';
      await waitFor(() =>
        expect(lastFrame()).toContain('update needs Git credentials'),
      );
      stdin.write('\r');
      await waitFor(() => expect(lastFrame()).toContain(hint));
      // Disable, Add to Favorites, Change scope, Mark for Update.
      for (let i = 0; i < 3; i++) stdin.write('\x1B[B');
      stdin.write('\r');
      await waitFor(() => expect(lastFrame()).not.toContain(hint));

      stdin.write('\x1b');
      await waitFor(() => expect(lastFrame()).toContain('Enter details'));
      expect(lastFrame()).not.toContain('update needs Git credentials');
      expect(updates.get('alpha')).toBe(state);
      stdin.write('\r');
      await waitFor(() => expect(lastFrame()).toContain('Mark for Update'));
      expect(lastFrame()).not.toContain(hint);
      if (state === ExtensionUpdateState.UPDATE_AVAILABLE) {
        expect(dispatch).toHaveBeenLastCalledWith({
          type: 'SET_PROCESSED',
          payload: { name: 'alpha', processed: true },
        });
        expect(lastFrame()).toContain('Update Now');
      }
      expect(manager.updateExtension).not.toHaveBeenCalled();
    },
  );

  it('renders the tab bar with all three tabs', () => {
    const { lastFrame } = renderDialog(createConfig(createManager()));
    const frame = lastFrame();
    expect(frame).toContain('Discover');
    expect(frame).toContain('Installed');
    expect(frame).toContain('Sources');
  });

  it.each([16, 20])(
    'R2-1 keeps selection and a wrapped status inside %i clipped rows',
    async (rows) => {
      const status = '错误：插件权限配置无效，请检查工作区设置。'.repeat(4);
      const manager = createManager({
        extensions: Array.from({ length: 24 }, (_, index) =>
          mockExtension(`entry-${String(index).padStart(2, '0')}`),
        ),
      });
      manager.disableExtension.mockRejectedValueOnce(new Error(status));
      const { stdin, lastFrame, unmount } = renderDialog(
        createConfig(manager),
        {
          bounds: { columns: 70, rows },
        },
      );
      await waitFor(() => expect(lastFrame()).toContain('entry-00'));
      for (let index = 0; index < 16; index++) {
        stdin.write('\x1b[B');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await waitFor(() => expect(lastFrame()).toMatch(/●.*entry-16/));
      const frame = stripAnsi(lastFrame() ?? '');
      expect(frame.split('\n').length).toBeLessThanOrEqual(rows);
      expect(frame).toMatch(/●.*entry-16/);
      expect(frame).toContain('↑↓ navigate');
      stdin.write(' ');
      await waitFor(() => expect(manager.disableExtension).toHaveBeenCalled());
      await waitFor(() => expect(lastFrame()).toContain('错误：插件权限'));
      await waitFor(() => expect(lastFrame()).toMatch(/●.*entry-16/));
      const errorFrame = stripAnsi(lastFrame() ?? '');
      expect(errorFrame.split('\n').length).toBeLessThanOrEqual(rows);
      expect(errorFrame).toMatch(/●.*entry-16/);
      expect(errorFrame.replace(/[│\s]/g, '')).toContain(
        status.replace(/\s/g, ''),
      );
      expect(errorFrame).toContain('↑↓ navigate');
      unmount();
    },
  );

  it('caps its width on a wide terminal so the status column is not clipped', async () => {
    // Regression: the dialog computed boxWidth = columns - 4 with no cap, while
    // the app's main content area is capped at 100 cols (AppContainer). On a
    // wide terminal the dialog overflowed its container and the right-aligned
    // status column ("Extension v… (…)") was clipped off-screen to a sliver
    // ("扩…"). The dialog must stay within ~100 columns regardless of terminal
    // width. Rendered through a 200-column stdout to exercise the wide case.
    const original = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    Object.defineProperty(process.stdout, 'columns', {
      value: 200,
      configurable: true,
    });
    let unmount: (() => void) | undefined;
    try {
      const r = renderWide(
        createConfig(
          createManager({
            extensions: [mockExtension('alpha'), mockExtension('beta', false)],
          }),
        ),
        200,
      );
      unmount = r.unmount;
      await waitFor(() => {
        expect(stripAnsi(r.lastFrame())).toContain('alpha');
      });
      const frame = stripAnsi(r.lastFrame());
      // No rendered line spills past the ~100-col content area (the uncapped
      // dialog produced ~196-col lines and clipped the status column).
      const widest = Math.max(...frame.split('\n').map((line) => line.length));
      expect(widest).toBeLessThanOrEqual(102);
      // And the status column is fully present, not truncated to a sliver.
      expect(frame).toMatch(/v1\.0\.0\s*\([^)]+\)/);
    } finally {
      unmount?.();
      if (original) {
        Object.defineProperty(process.stdout, 'columns', original);
      } else {
        // Non-TTY (CI/piped stdout): `columns` is inherited from the prototype,
        // so there was no own-property to restore. Delete the override we added
        // so it doesn't leak `200` into later test files via useTerminalSize.
        delete (process.stdout as unknown as Record<string, unknown>)[
          'columns'
        ];
      }
    }
  });

  it('shows discovered plugins on the Discover tab', async () => {
    const discovered: DiscoveredPlugin[] = [
      {
        marketplaceName: 'Skills',
        name: 'pdf',
        description: 'PDF tools',
        installSource: 'anthropics/skills:pdf',
        installed: false,
      },
      {
        marketplaceName: 'Skills',
        name: 'docx',
        installSource: 'anthropics/skills:docx',
        installed: true,
      },
    ];
    const { lastFrame } = renderDialog(
      createConfig(createManager({ discovered })),
      { initialTab: EXTENSIONS_TABS.DISCOVER },
    );
    await waitFor(() => {
      expect(lastFrame()).toContain('pdf');
    });
    expect(lastFrame()).toContain('docx');
    expect(lastFrame()).toContain('installed');
  });

  it('opens a CC-style plugin detail with an inline scope selector on Enter', async () => {
    const discovered: DiscoveredPlugin[] = [
      {
        marketplaceName: 'claude-plugins-official',
        name: '42crunch-api-security-testing',
        description: 'Automate API security directly in your workflow.',
        author: '42Crunch',
        homepage: 'https://example.com/42crunch',
        components: { skills: ['42crunch-audit', '42crunch-scan'] },
        installSource: 'owner/repo:42crunch-api-security-testing',
        installed: false,
      },
    ];
    const { stdin, lastFrame } = renderDialog(
      createConfig(createManager({ discovered })),
      { initialTab: EXTENSIONS_TABS.DISCOVER },
    );
    await waitFor(() => {
      expect(lastFrame()).toContain('42crunch-api-security-testing');
    });
    stdin.write('\r'); // Enter -> detail
    await waitFor(() => {
      expect(lastFrame()).toContain('Extension details');
    });
    const frame = lastFrame();
    expect(frame).toContain('from claude-plugins-official');
    expect(frame).toContain('By: 42Crunch');
    expect(frame).toContain('Will install:');
    expect(frame).toContain('42crunch-audit');
    // Inline action selector with the two scopes + homepage + back.
    expect(frame).toContain('Install for you (user scope)');
    expect(frame).toContain('project scope');
    expect(frame).toContain('Open homepage');
    expect(frame).toContain('Back to extension list');
  });

  it('windows a long Discover list with a scroll hint and count header', async () => {
    const discovered: DiscoveredPlugin[] = Array.from(
      { length: 15 },
      (_, i) => ({
        marketplaceName: 'mkt',
        name: `plugin-${i}`,
        installSource: `owner/repo:plugin-${i}`,
        installed: false,
      }),
    );
    const { lastFrame } = renderDialog(
      createConfig(createManager({ discovered })),
      { initialTab: EXTENSIONS_TABS.DISCOVER },
    );
    await waitFor(() => {
      expect(lastFrame()).toContain('plugin-0');
    });
    const frame = lastFrame();
    expect(frame).toContain('Discover extensions');
    expect(frame).toContain('(1/15)');
    expect(frame).toContain('Search'); // search box
    // Not all 15 fit; the more-below indicator is shown.
    expect(frame).toContain('more below');
    // The last item is scrolled out of the initial window.
    expect(frame).not.toContain('plugin-14');
  });

  it('filters the Discover list as you type', async () => {
    const discovered: DiscoveredPlugin[] = [
      {
        marketplaceName: 'm',
        name: 'alpha',
        installSource: 'o/r:alpha',
        installed: false,
      },
      {
        marketplaceName: 'm',
        name: 'beta',
        installSource: 'o/r:beta',
        installed: false,
      },
      {
        marketplaceName: 'm',
        name: 'gamma',
        installSource: 'o/r:gamma',
        installed: false,
      },
    ];
    const { stdin, lastFrame } = renderDialog(
      createConfig(createManager({ discovered })),
      { initialTab: EXTENSIONS_TABS.DISCOVER },
    );
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    for (const ch of 'beta') {
      stdin.write(ch); // type-to-search, one printable char at a time
    }
    await waitFor(() => {
      expect(lastFrame()).toContain('beta');
      expect(lastFrame()).not.toContain('alpha');
    });
    expect(lastFrame()).not.toContain('gamma');
    expect(lastFrame()).toContain('(1/1)');
  });

  it('prompts to add a marketplace when none discovered', async () => {
    const { lastFrame } = renderDialog(createConfig(createManager()), {
      initialTab: EXTENSIONS_TABS.DISCOVER,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('No extensions discovered');
    });
  });

  it('groups installed plugins by scope on the Installed tab', async () => {
    const config = createConfig(
      createManager({
        extensions: [
          mockExtension('alpha', true),
          mockExtension('beta', false),
        ],
        scopes: { alpha: 'user' },
      }),
    );
    const { lastFrame } = renderDialog(config, {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    const frame = lastFrame();
    expect(frame).toContain('User level');
    expect(frame).toContain('Disabled');
    expect(frame).toContain('beta');
    // Plugins show their type + version (parallel to "MCP"), not a bare version.
    expect(frame).toContain('Extension v1.0.0');
  });

  it('nests extension-bundled MCP servers under their extension on the Installed tab', async () => {
    const ext = mockExtension('alpha', true);
    (ext as unknown as { mcpServers: Record<string, unknown> }).mcpServers = {
      'alpha-mcp': { command: 'node' },
    };
    const config = createConfig(
      createManager({ extensions: [ext, mockExtension('beta', true)] }),
      {
        mcpServers: {
          'alpha-mcp': { command: 'node', extensionName: 'alpha' },
        },
      },
    );
    const { stdin, lastFrame } = renderDialog(config, {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha-mcp');
    });
    const frame = lastFrame()!;
    // Bundled MCP renders indented under its parent extension.
    expect(frame).toContain('└ alpha-mcp');
    // The group count only includes top-level items (the two extensions).
    expect(frame).toContain('User level (2)');
    // MCP rows show the live connection state, not a bare enabled flag.
    expect(frame).toContain('disconnected');
    // Enter on the nested row opens the MCP detail view with Extension source.
    stdin.write('\x1B[B'); // down: alpha -> alpha-mcp
    await waitFor(() => {
      expect(lastFrame()).toMatch(/●\uFE0E\s+└ alpha-mcp/);
    });
    stdin.write('\r');
    await waitFor(() => {
      expect(lastFrame()).toContain('Source:');
    });
    expect(lastFrame()).toContain('Extension');
  });

  it('shows needs-authentication for an MCP that failed auth instead of a bare active state', async () => {
    mcpServerRequiresOAuth.set('oauth-mcp', true);
    try {
      const config = createConfig(createManager(), {
        mcpServers: { 'oauth-mcp': { command: 'node' } },
      });
      const { lastFrame } = renderDialog(config, {
        initialTab: EXTENSIONS_TABS.INSTALLED,
      });
      await waitFor(() => {
        expect(lastFrame()).toContain('oauth-mcp');
      });
      expect(lastFrame()).toContain('needs authentication');
      expect(lastFrame()).not.toContain('(active)');
    } finally {
      mcpServerRequiresOAuth.delete('oauth-mcp');
    }
  });

  it('disables an extension-bundled MCP server individually with Space', async () => {
    const ext = mockExtension('alpha', true);
    (ext as unknown as { mcpServers: Record<string, unknown> }).mcpServers = {
      'alpha-mcp': { command: 'node' },
    };
    const manager = createManager({ extensions: [ext] });
    const config = createConfig(manager, {
      mcpServers: {
        'alpha-mcp': { command: 'node', extensionName: 'alpha' },
      },
    });
    const { stdin, lastFrame } = renderDialog(config, {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha-mcp');
    });
    stdin.write('\x1B[B'); // down: alpha -> alpha-mcp
    await waitFor(() => {
      expect(lastFrame()).toMatch(/●\uFE0E\s+└ alpha-mcp/);
    });
    stdin.write(' '); // Space -> disable just this server
    await waitFor(() => {
      // The disable is recorded against the extension, not mcp.excluded.
      expect(manager.setMcpServerDisabled).toHaveBeenCalledWith(
        'alpha',
        'alpha-mcp',
        true,
      );
    });
  });

  it('toggles favorite when pressing f on the Installed tab', async () => {
    const manager = createManager({
      extensions: [mockExtension('alpha', true)],
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    stdin.write('f');
    await waitFor(() => {
      expect(manager.toggleFavorite).toHaveBeenCalledWith('alpha');
    });
  });

  it('moves a plugin into the Favorites group after favoriting (regroup/reload)', async () => {
    const favorites: string[] = [];
    const manager = createManager({
      extensions: [mockExtension('alpha', true), mockExtension('beta', true)],
    });
    manager.getFavorites = vi.fn(() => [...favorites]);
    manager.toggleFavorite = vi.fn((name: string) => {
      const i = favorites.indexOf(name);
      if (i >= 0) {
        favorites.splice(i, 1);
        return false;
      }
      favorites.push(name);
      return true;
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.INSTALLED,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    // Initially there is no Favorites group.
    expect(lastFrame()).not.toContain('Favorites');
    stdin.write('f'); // favorite the selected item (alpha, first in the list)
    await waitFor(() => {
      expect(lastFrame()).toContain('Favorites');
    });
    expect(manager.toggleFavorite).toHaveBeenCalledWith('alpha');
    // The list re-rendered cleanly (no stuck/empty frame) and still shows beta.
    expect(lastFrame()).toContain('beta');
  });

  it('shows the install/add actions and grouped sections on the Marketplaces tab', async () => {
    const config = createConfig(
      createManager({
        sources: [
          { name: 'Skills', source: 'anthropics/skills', type: 'github' },
        ],
      }),
    );
    const { lastFrame } = renderDialog(config, {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Add new marketplace');
    });
    const frame = lastFrame();
    // 'Add new' is the section title for the action rows; it also appears inside
    // '+ Add new marketplace', so assert it renders at least twice (title + row).
    expect((frame?.split('Add new').length ?? 1) - 1).toBeGreaterThanOrEqual(2);
    expect(frame).toContain('Install a new extension');
    expect(frame).toContain('Claude plugin marketplace'); // (Claude) annotation
    expect(frame).toContain('Marketplaces'); // section header
    expect(frame).toContain('Skills');
  });

  it('shows a CC-style marketplace detail with installed plugins and actions', async () => {
    const manager = createManager({
      extensions: [mockExtension('pdf', true)], // installed, belongs to Skills
      sources: [
        { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      ],
    });
    manager.loadSource = vi.fn().mockResolvedValue({
      name: 'Skills',
      owner: { name: 'o', email: 'e' },
      plugins: [
        { name: 'pdf', version: '1', description: 'PDF tools', source: 'a/s' },
        { name: 'docx', version: '1', source: 'a/s' },
      ],
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    // Wait until the list has loaded (and the keypress handler re-subscribed).
    await waitFor(() => {
      expect(lastFrame()).toContain('Skills');
    });
    // Installed extensions are not listed here; rows are:
    // Install ext (0), Add marketplace (1), Skills (2).
    stdin.write('\x1B[B');
    stdin.write('\x1B[B');
    await waitFor(() => {
      expect(lastFrame()).toContain('●\uFE0E Skills');
    });
    stdin.write('\r'); // Enter -> open detail
    await waitFor(() => {
      expect(lastFrame()).toContain('available extensions');
    });
    const frame = lastFrame();
    expect(frame).toContain('2 available extensions');
    // The detail still reflects which of this marketplace's plugins are
    // installed, even though the tab list no longer shows extensions.
    expect(frame).toContain('Installed extensions (1):');
    expect(frame).toContain('pdf');
    expect(frame).toContain('Browse extensions (2)');
    expect(frame).toContain('Update marketplace');
    expect(frame).toContain('Remove marketplace');
    // The footer advertises the R refresh shortcut once the detail has loaded.
    await waitFor(() => {
      expect(lastFrame()).toContain('R refresh');
    });
  });

  it('collapses a long installed-plugins list in the marketplace detail', async () => {
    const installed = Array.from({ length: 8 }, (_, i) =>
      mockExtension(`ext-${i}`, true),
    );
    const manager = createManager({
      extensions: installed,
      sources: [
        { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      ],
    });
    manager.loadSource = vi.fn().mockResolvedValue({
      name: 'Skills',
      owner: { name: 'o', email: 'e' },
      plugins: installed.map((ext) => ({
        name: ext.name,
        version: '1',
        source: 'a/s',
      })),
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Skills');
    });
    stdin.write('\x1B[B');
    stdin.write('\x1B[B');
    await waitFor(() => {
      expect(lastFrame()).toContain('●\uFE0E Skills');
    });
    stdin.write('\r'); // open detail
    await waitFor(() => {
      expect(lastFrame()).toContain('Installed extensions (8):');
    });
    const frame = lastFrame();
    // First five are shown; the rest collapse into a summary line.
    expect(frame).toContain('ext-0');
    expect(frame).toContain('ext-4');
    expect(frame).not.toContain('ext-5');
    expect(frame).toContain('and 3 more');
  });

  it('retries a failed marketplace load when R is pressed', async () => {
    const manager = createManager({
      sources: [
        { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      ],
    });
    // First load fails (null), retry succeeds.
    manager.loadSource = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        name: 'Skills',
        owner: { name: 'o', email: 'e' },
        plugins: [{ name: 'pdf', version: '1', source: 'a/s' }],
      });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Skills');
    });
    stdin.write('\x1B[B');
    stdin.write('\x1B[B');
    await waitFor(() => {
      expect(lastFrame()).toContain('●\uFE0E Skills');
    });
    stdin.write('\r'); // open detail -> first load fails
    await waitFor(() => {
      expect(lastFrame()).toContain('Could not load this marketplace.');
    });
    // The retry hint shows both inline and in the bottom footer.
    await waitFor(() => {
      expect((lastFrame()?.split('Press R to retry').length ?? 1) - 1).toBe(2);
    });
    stdin.write('r'); // retry -> second load succeeds
    await waitFor(() => {
      expect(lastFrame()).toContain('1 available extensions');
    });
    expect(manager.loadSource).toHaveBeenCalledTimes(2);
  });

  it('Browse plugins jumps to Discover filtered by the marketplace', async () => {
    const manager = createManager({
      sources: [
        { name: 'Skills', source: 'anthropics/skills', type: 'github' },
      ],
      discovered: [
        {
          marketplaceName: 'Skills',
          name: 'pdf',
          installSource: 'a/s:pdf',
          installed: false,
        },
        {
          marketplaceName: 'Skills',
          name: 'docx',
          installSource: 'a/s:docx',
          installed: false,
        },
        {
          marketplaceName: 'Other',
          name: 'zzz',
          installSource: 'o/o:zzz',
          installed: false,
        },
      ],
    });
    manager.loadSource = vi.fn().mockResolvedValue({
      name: 'Skills',
      owner: { name: 'o', email: 'e' },
      plugins: [
        { name: 'pdf', version: '1', source: 'a/s' },
        { name: 'docx', version: '1', source: 'a/s' },
      ],
    });
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Skills'); // list loaded
    });
    // Rows: Install ext (0), Add marketplace (1), Skills (2).
    stdin.write('\x1B[B');
    stdin.write('\x1B[B');
    await waitFor(() => {
      expect(lastFrame()).toContain('●\uFE0E Skills');
    });
    stdin.write('\r'); // Enter -> detail
    await waitFor(() => {
      expect(lastFrame()).toContain('Browse extensions (2)');
    });
    stdin.write('\r'); // select "Browse extensions" -> Discover filtered
    await waitFor(() => {
      expect(lastFrame()).toContain('Discover extensions');
    });
    const frame = lastFrame();
    // Filtered to the Skills marketplace: its extensions show, the other not.
    expect(frame).toContain('Skills');
    expect(frame).toContain('pdf');
    expect(frame).toContain('docx');
    expect(frame).not.toContain('zzz');
  });

  it('switches tabs with the Tab key', async () => {
    const config = createConfig(
      createManager({ extensions: [mockExtension('alpha', true)] }),
    );
    const { stdin, lastFrame } = renderDialog(config);
    // Starts on Installed (first tab).
    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    stdin.write('\t'); // -> Discover
    await waitFor(() => {
      expect(lastFrame()).toContain('No extensions discovered');
    });
  });

  it('closes on Escape from a tab root', async () => {
    const onClose = vi.fn();
    const { stdin } = renderDialog(createConfig(createManager()), { onClose });
    await waitFor(() => {});
    stdin.write('\x1b'); // escape
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
  });

  it('does not close on Escape while a tab sub-view is open', async () => {
    const onClose = vi.fn();
    const manager = createManager();
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      onClose,
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Install a new extension');
    });
    stdin.write('\r'); // Enter on row 0 -> install-extension sub-view (locks tabs)
    await waitFor(() => {
      expect(lastFrame()).toContain('Enter extension source:');
    });
    stdin.write('\x1b'); // Escape should return to the list, not close the dialog
    await waitFor(() => {
      expect(lastFrame()).toContain('Install a new extension');
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('opens the install-extension input view on Enter', async () => {
    const { stdin, lastFrame } = renderDialog(createConfig(createManager()), {
      initialTab: EXTENSIONS_TABS.SOURCES,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Install a new extension');
    });
    stdin.write('\r'); // Enter on the first row (Install a new extension)
    await waitFor(() => {
      expect(lastFrame()).toContain('Install Extension');
    });
    const frame = lastFrame();
    expect(frame).toContain('Enter extension source:');
    expect(frame).toContain('owner/repo (GitHub)');
    expect(frame).toContain('@scope/name (npm)');
  });

  it('renders a pending install consent prompt in place of the tabs', async () => {
    const uiState = {
      extensionsUpdateState: new Map<string, ExtensionUpdateState>(),
      confirmUpdateExtensionRequests: [
        { prompt: 'Do you trust this extension?', onConfirm: vi.fn() },
      ],
      settingInputRequests: [],
      pluginChoiceRequests: [],
    } as unknown as UIState;
    const { lastFrame } = renderDialog(createConfig(createManager()), {
      initialTab: EXTENSIONS_TABS.DISCOVER,
      uiState,
    });
    await waitFor(() => {
      expect(lastFrame()).toContain('Do you trust this extension?');
    });
    // The tab content is hidden while the prompt is shown, but the dialog
    // (and its tab state) stays mounted.
    expect(lastFrame()).not.toContain('Discover extensions');
  });

  it('adopts the state a successful update settled on into the app-level map', async () => {
    const manager = createManager({ extensions: [mockExtension('alpha')] });
    manager.updateExtension = vi.fn(
      async (
        ext: Extension,
        _state: ExtensionUpdateState,
        callback: (name: string, state: ExtensionUpdateState) => void,
      ) => {
        callback(ext.name, ExtensionUpdateState.UPDATING);
        callback(ext.name, ExtensionUpdateState.UPDATED);
        return {
          name: ext.name,
          originalVersion: '1.0.0',
          updatedVersion: '1.0.1',
        };
      },
    );
    const dispatchExtensionStateUpdate = vi.fn();
    const { stdin, lastFrame } = renderDialog(createConfig(manager), {
      uiState: createUIState(
        new Map([['alpha', ExtensionUpdateState.UPDATE_AVAILABLE]]),
        dispatchExtensionStateUpdate,
      ),
    });

    await waitFor(() => {
      expect(lastFrame()).toContain('alpha');
    });
    stdin.write('\r'); // Enter -> plugin detail
    await waitFor(() => {
      expect(lastFrame()).toContain('Update Now');
    });
    // Disable, Add to Favorites, Change scope, Mark for Update, Update Now.
    for (let i = 0; i < 4; i++) {
      stdin.write('\x1B[B');
    }
    stdin.write('\r');

    await waitFor(() => {
      expect(dispatchExtensionStateUpdate).toHaveBeenCalledWith({
        type: 'SET_STATE',
        payload: { name: 'alpha', state: ExtensionUpdateState.UPDATED },
      });
    });
    // The extension is current again, so the menu stops offering the update.
    await waitFor(() => {
      expect(lastFrame()).not.toContain('Update Now');
    });
  });
});
