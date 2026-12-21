/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI /hooks health markers and toggle keys. The native renderer is faked
 * exactly as in dialogs-hooks.test.tsx: box/text render as div/span and every
 * useKeyboard consumer receives each key.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    width: 100,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text' || type === 'scrollbox') {
        return React.createElement(
          type === 'text' ? 'span' : 'div',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    useKeyboard: (handler: (key: unknown) => void) => {
      const ref = React.useRef(handler);
      ref.current = handler;
      React.useEffect(() => {
        const fn = (key: unknown) => ref.current(key);
        mocks.state.keyboardHandlers.push(fn);
        return () => {
          const index = mocks.state.keyboardHandlers.indexOf(fn);
          if (index >= 0) mocks.state.keyboardHandlers.splice(index, 1);
        };
      }, []);
    },
    useRenderer: () => ({
      addInputHandler: () => {},
      removeInputHandler: () => {},
    }),
    useTerminalDimensions: () => ({ width: mocks.state.width, height: 40 }),
  };
});

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { loadSettings } from '../../config/settings.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  collectManagedHooks,
  computeHookKey,
  hookKeyForRuntimeRow,
  toggleHookDisabled,
} from '../../config/hook-management.js';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../../test-utils/hook-settings-fixture.js';
import { OpenTuiHooksDialog } from './dialogs-hooks.js';
import type { HooksListingRow } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';

const BROKEN_COMMAND = '/Users/dev/.local/bin/notify';

function baseKeyEvent(overrides: Record<string, unknown>) {
  return {
    name: '',
    sequence: '',
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    hyper: false,
    eventType: 'press',
    preventDefault: () => {},
    stopPropagation: () => {},
    ...overrides,
  };
}

async function press(name: string): Promise<void> {
  await act(async () => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler(baseKeyEvent({ name, sequence: name }));
    }
  });
}

async function pressBurst(names: readonly string[]): Promise<void> {
  await act(async () => {
    for (const name of names) {
      for (const handler of [...mocks.state.keyboardHandlers]) {
        handler(baseKeyEvent({ name, sequence: name }));
      }
    }
  });
}

function configWith(
  commands: string[],
  extraConfigs: HookConfig[] = [],
): Config {
  const hookSystem = {
    getAllHooks: () => [
      ...commands.map((command) => ({
        source: HooksConfigSource.User,
        enabled: true,
        eventName: HookEventName.PreToolUse,
        config: { type: HookType.Command, command },
      })),
      ...extraConfigs.map((config) => ({
        source: HooksConfigSource.User,
        enabled: true,
        eventName: HookEventName.PreToolUse,
        config,
      })),
    ],
    getSessionHooksManager: () => ({ getAllSessionHooks: () => [] }),
  };
  return {
    getHookSystem: () => hookSystem,
    getDisableAllHooks: () => false,
    isSafeMode: () => false,
    getBareMode: () => false,
    getSessionId: () => 'session-1',
    isTrustedFolder: () => true,
    isExplicitlyTrustedFolder: () => true,
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
    getTrustWithheldProjectHooks: () => undefined,
    getExtensions: () => [],
  } as unknown as Config;
}

describe('OpenTuiHooksDialog health and toggle', () => {
  let fixture: HookSettingsFixture;
  let settings: LoadedSettings;

  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
    fixture = createHookSettingsFixture('hooks-opentui-');
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  async function openHandlers(onToggleHook = vi.fn()) {
    render(
      <OpenTuiHooksDialog
        config={configWith([BROKEN_COMMAND, 'echo healthy'])}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
  }

  it('renders a standard fallback for a non-string optional name', async () => {
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith(
          ['echo healthy'],
          [
            {
              type: HookType.Http,
              url: 'https://example.invalid',
              name: {},
            } as unknown as HookConfig,
          ],
        )}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
    expect(document.body.textContent).toContain('https://example.invalid');
    expect(document.body.textContent).not.toContain('[object Object]');
    await press('down');
    await press('d');
    const row = onToggleHook.mock.calls[0]![0] as HooksListingRow;
    expect(row.displayText).toBe('https://example.invalid');
    expect(row.name).toBeUndefined();
    expect(row.config.name).toBeUndefined();
  });

  it('marks a broken hook in the handler list', async () => {
    await openHandlers();
    expect(screen.getByText(/broken/)).toBeTruthy();
    expect(screen.getByText(/Space or d to toggle/)).toBeTruthy();
  });

  it('renders with a minimal settings projection', async () => {
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith([BROKEN_COMMAND])}
        settings={{ merged: {} } as LoadedSettings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    expect(screen.getByText('Hooks')).toBeTruthy();
    await press('return');
    await press('return');
    expect(screen.getByText(/broken/)).toBeTruthy();
  });

  it('does not toggle or advertise a toggle before a hook row is selected', async () => {
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith([BROKEN_COMMAND])}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    expect(screen.queryByText(/Space or d to toggle/)).toBeNull();
    await press('d');
    await press('space');
    expect(onToggleHook).not.toHaveBeenCalled();
    await press('return');
    expect(screen.getByText('PreToolUse - Matchers')).toBeTruthy();
  });

  it('calls onToggleHook with the selected row on d', async () => {
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith([BROKEN_COMMAND, 'echo healthy'])}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
    await press('down');
    await press('d');
    expect(onToggleHook).toHaveBeenCalledTimes(1);
    const row = onToggleHook.mock.calls[0]![0] as HooksListingRow;
    expect(row.displayText).toBe('echo healthy');
  });

  it('calls onToggleHook from the detail step on space', async () => {
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith([BROKEN_COMMAND])}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
    await press('return');
    expect(screen.getByText('Hook details')).toBeTruthy();
    expect(screen.getByText(/Health:/)).toBeTruthy();
    await press('space');
    expect(onToggleHook).toHaveBeenCalledTimes(1);
  });

  it('toggles the live row when down and d arrive in one keyboard burst', async () => {
    const onToggleHook = vi.fn();
    await openHandlers(onToggleHook);
    await pressBurst(['down', 'd']);
    expect(onToggleHook).toHaveBeenCalledTimes(1);
    const row = onToggleHook.mock.calls[0]![0] as HooksListingRow;
    expect(row.displayText).toBe('echo healthy');
  });

  it('allows a toggle on the row visible in a one-line viewport', async () => {
    const onToggleHook = vi.fn();
    const props = {
      config: configWith([BROKEN_COMMAND, 'echo healthy']),
      settings,
      onClose: vi.fn(),
      onToggleHook,
      availableTerminalHeight: 40,
    };
    const rendered = render(<OpenTuiHooksDialog {...props} />);
    await press('return');
    await press('return');
    expect(document.body.textContent).toContain(BROKEN_COMMAND);
    await act(async () => {
      rendered.rerender(
        <OpenTuiHooksDialog {...props} availableTerminalHeight={1} />,
      );
    });
    expect(document.body.textContent).toContain(BROKEN_COMMAND);
    await pressBurst(['d']);
    expect(onToggleHook).toHaveBeenCalledTimes(1);
    const row = onToggleHook.mock.calls[0]![0] as HooksListingRow;
    expect(row.displayText).toBe(BROKEN_COMMAND);
  });

  it('refuses a toggle that moved beyond the painted rows in a key burst', async () => {
    const onToggleHook = vi.fn();
    const props = {
      config: configWith([BROKEN_COMMAND, 'echo healthy']),
      settings,
      onClose: vi.fn(),
      onToggleHook,
      availableTerminalHeight: 1,
    };
    render(<OpenTuiHooksDialog {...props} />);
    await press('return');
    await press('return');
    expect(document.body.textContent).toContain(BROKEN_COMMAND);
    expect(document.body.textContent).not.toContain('echo healthy');
    await pressBurst(['down', 'd']);
    expect(onToggleHook).not.toHaveBeenCalled();
  });

  it('shows the persisted disabled marker and detail status', async () => {
    const key = computeHookKey(
      commandHook(BROKEN_COMMAND) as never,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [commandHook(BROKEN_COMMAND)]),
        disabled: [key],
      },
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    render(
      <OpenTuiHooksDialog
        config={configWith([BROKEN_COMMAND])}
        settings={settings}
        onClose={vi.fn()}
      />,
    );
    await press('return');
    await press('return');
    expect(screen.getByText(/disabled \(hooks\.disabled\)/)).toBeTruthy();
    await press('return');
    expect(screen.getByText('disabled (hooks.disabled)')).toBeTruthy();
  });

  it('retains a valid name for alias state, detail display and toggle identity', async () => {
    const named: HookConfig = {
      type: HookType.Command,
      command: BROKEN_COMMAND,
      name: 'named-open-tui',
    };
    fixture.writeUser({ hooks: { disabled: ['named-open-tui'] } });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith([], [named])}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
    expect(screen.getByText(/disabled \(hooks\.disabled\)/)).toBeTruthy();
    await press('return');
    expect(screen.getByText('named-open-tui')).toBeTruthy();
    await press('d');
    expect(onToggleHook).toHaveBeenCalledTimes(1);
    expect(onToggleHook.mock.calls[0]![0]).toMatchObject({
      name: 'named-open-tui',
    });
  });

  it('does not toggle a hidden handler when Escape and d arrive in one burst', async () => {
    const onToggleHook = vi.fn();
    await openHandlers(onToggleHook);
    await pressBurst(['down', 'd']);
    await pressBurst(['escape', 'd']);
    expect(screen.getByText('PreToolUse - Matchers')).toBeTruthy();
    expect(onToggleHook).toHaveBeenCalledTimes(1);
    const row = onToggleHook.mock.calls[0]![0] as HooksListingRow;
    expect(row.displayText).toBe('echo healthy');
  });

  it('ignores Ctrl+D and Meta+D as hook toggles', async () => {
    const onToggleHook = vi.fn();
    await openHandlers(onToggleHook);
    await act(async () => {
      for (const handler of [...mocks.state.keyboardHandlers]) {
        handler(baseKeyEvent({ name: 'd', sequence: 'd', ctrl: true }));
        handler(baseKeyEvent({ name: 'd', sequence: 'd', meta: true }));
        handler(baseKeyEvent({ name: 'd', sequence: 'd', option: true }));
        handler(baseKeyEvent({ name: 'd', sequence: 'd', super: true }));
      }
    });
    expect(onToggleHook).not.toHaveBeenCalled();
  });

  it('leaves Escape walking back without toggling', async () => {
    const onToggleHook = vi.fn();
    const onClose = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith([BROKEN_COMMAND])}
        settings={settings}
        onClose={onClose}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
    await press('escape');
    expect(screen.getByText('PreToolUse - Matchers')).toBeTruthy();
    expect(onToggleHook).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refreshes in-place toggle state when refreshToken bumps', async () => {
    const key = computeHookKey(
      commandHook(BROKEN_COMMAND) as never,
      'PreToolUse',
      undefined,
    );
    const cfg = configWith([BROKEN_COMMAND]);
    const rendered = render(
      <OpenTuiHooksDialog
        config={cfg}
        settings={settings}
        onClose={vi.fn()}
        refreshToken={0}
      />,
    );
    await press('return');
    await press('return');
    expect(screen.queryByText(/disabled \(hooks\.disabled\)/)).toBeNull();
    toggleHookDisabled(settings, { key });
    await act(async () => {
      rendered.rerender(
        <OpenTuiHooksDialog
          config={cfg}
          settings={settings}
          onClose={vi.fn()}
          refreshToken={1}
        />,
      );
    });
    expect(screen.getByText(/disabled \(hooks\.disabled\)/)).toBeTruthy();
  });

  it('preserves raw key with non-string name, flags numeric-string timeout, and reads viewRef on return+escape burst', async () => {
    vi.stubEnv('OTUI_RAW_VAR', 'expanded-val');
    const rawCmd = commandHook('echo ${OTUI_RAW_VAR}', {
      name: 123 as unknown as string,
      timeout: '60000' as unknown as number,
    });
    const rawKey = computeHookKey(
      commandHook('echo ${OTUI_RAW_VAR}') as never,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [rawCmd]),
        disabled: [rawKey],
      },
    });
    settings = loadSettings(fixture.workspace, { workspaceTrusted: true });
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith(
          [],
          [
            {
              type: HookType.Command,
              command: 'echo expanded-val',
              name: 123 as unknown as string,
              timeout: '60000' as unknown as number,
            },
          ],
        )}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
    expect(screen.getByText(/\[warning\]/)).toBeTruthy();
    expect(screen.getByText(/disabled \(hooks\.disabled\)/)).toBeTruthy();
    await press('d');
    const toggledRow = onToggleHook.mock.calls[0]![0] as HooksListingRow;
    expect(
      hookKeyForRuntimeRow(collectManagedHooks(settings).hooks, toggledRow),
    ).toBe(rawKey);
    await pressBurst(['return', 'escape']);
    expect(screen.queryByText('PreToolUse - Matchers')).toBeNull();
    expect(screen.getByText(/disabled \(hooks\.disabled\)/)).toBeTruthy();
  });

  it('does not treat a core-coerced non-string name on a withheld hook as a real hooks.disabled alias', async () => {
    const numericNamed = commandHook('echo repo-hook', {
      name: 123 as unknown as string,
    });
    fixture.writeUser({ hooks: { disabled: ['123'] } });
    fixture.writeWorkspace({
      hooks: hookBlock('PreToolUse', [numericNamed]),
    });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const withheldConfig = {
      getDisableAllHooks: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      isTrustedFolder: () => true,
      getHookSystem: () => ({
        getAllHooks: () => [],
        getSessionHooksManager: () => ({
          getAllSessionHooks: () => [],
        }),
      }),
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
      getWithheldProjectHooks: () => hookBlock('PreToolUse', [numericNamed]),
      getTrustWithheldProjectHooks: () => undefined,
      isProjectHooksPendingApproval: () => true,
      isProjectHooksRejected: () => false,
      getExtensions: () => [],
      getSessionId: () => undefined,
    } as unknown as Config;
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={withheldConfig}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
    expect(screen.getByText(/echo repo-hook/)).toBeTruthy();
    expect(screen.queryByText(/disabled \(hooks\.disabled\)/)).toBeNull();
    await press('d');
    expect(onToggleHook).toHaveBeenCalledTimes(1);
    const toggledRow = onToggleHook.mock.calls[0]![0] as HooksListingRow;
    expect(toggledRow.name).toBeUndefined();
    expect(toggledRow.displayText).toBe('echo repo-hook');
  });

  it('keeps the raw identity of a non-string-named hook distinct from an unnamed same-command sibling', async () => {
    vi.stubEnv('R6_SECRET', 'same-cmd');
    const hookA = commandHook('echo ${R6_SECRET}', {
      name: 123 as unknown as string,
    });
    const hookB = commandHook('echo same-cmd');
    const rawKeyA = computeHookKey(
      commandHook('echo ${R6_SECRET}') as never,
      'PreToolUse',
      undefined,
    );
    const keyB = computeHookKey(hookB as never, 'PreToolUse', undefined);
    expect(rawKeyA).not.toBe(keyB);
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [hookA, hookB]),
        disabled: [rawKeyA],
      },
    });
    settings = loadSettings(fixture.workspace, { workspaceTrusted: true });
    const onToggleHook = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith(
          [],
          [
            {
              type: HookType.Command,
              command: 'echo same-cmd',
              name: 123 as unknown as string,
            },
            { type: HookType.Command, command: 'echo same-cmd' },
          ],
        )}
        settings={settings}
        onClose={vi.fn()}
        onToggleHook={onToggleHook}
      />,
    );
    await press('return');
    await press('return');
    expect(screen.getByText(/disabled \(hooks\.disabled\)/)).toBeTruthy();
    await press('d');
    expect(onToggleHook).toHaveBeenCalledTimes(1);
    expect(onToggleHook.mock.calls[0]![1]).toEqual({ key: rawKeyA });
  });

  it('does not mark a User hook as disabled from workspace hooks.disabled', async () => {
    const userKey = computeHookKey(
      commandHook('echo user-guard') as never,
      'PreToolUse',
      undefined,
    );
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [commandHook('echo user-guard')]),
    });
    fixture.writeWorkspace({ hooks: { disabled: [userKey] } });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    render(
      <OpenTuiHooksDialog
        config={configWith(['echo user-guard'])}
        settings={settings}
        onClose={vi.fn()}
      />,
    );
    await press('return');
    await press('return');
    expect(screen.queryByText(/disabled \(hooks\.disabled\)/)).toBeNull();
    await press('return');
    expect(screen.queryByText('hooks.disabled:')).toBeNull();
  });

  it('honors workspace hooks.disabled for trustGated project skill session hooks', async () => {
    const skillCmd = commandHook('echo project-skill');
    const skillKey = computeHookKey(skillCmd as never, 'PreToolUse', undefined);
    fixture.writeWorkspace({ hooks: { disabled: [skillKey] } });
    settings = loadSettings(fixture.workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    });
    const skillConfig = {
      getDisableAllHooks: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      isTrustedFolder: () => true,
      isExplicitlyTrustedFolder: () => true,
      getHookSystem: () => ({
        getAllHooks: () => [],
        getSessionHooksManager: () => ({
          getAllSessionHooks: () => [
            {
              eventName: 'PreToolUse',
              config: skillCmd,
              enabled: true,
              trustGated: true,
              skillRoot: '/repo/.qwen/skills/demo',
            },
          ],
        }),
      }),
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
      getWithheldProjectHooks: () => undefined,
      getTrustWithheldProjectHooks: () => undefined,
      isProjectHooksPendingApproval: () => false,
      isProjectHooksRejected: () => false,
      getExtensions: () => [],
      getSessionId: () => 'skill-session',
    } as unknown as Config;
    render(
      <OpenTuiHooksDialog
        config={skillConfig}
        settings={settings}
        onClose={vi.fn()}
      />,
    );
    await press('return');
    await press('return');
    expect(screen.getByText(/disabled \(hooks\.disabled\)/)).toBeTruthy();
    await press('return');
    expect(screen.getByText('hooks.disabled:')).toBeTruthy();
  });
});
