/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI /hooks dialog: the view helpers (event summaries, matcher groups,
 * banner, detail fields) and the drill-down through the dialog's keyboard
 * handlers. The native renderer is faked the same way as
 * dialogs-extensions.test.tsx: box/text render as div/span and every
 * useKeyboard consumer receives each key.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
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
import type { HooksListingRow } from '@qwen-code/qwen-code-core/hooks/hooks-listing.js';
import { computeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { LoadedSettings } from '../../config/settings.js';
import { DISPLAY_HOOK_EVENTS } from '../components/hooks/constants.js';
import {
  OpenTuiHooksDialog,
  formatHookTimeout,
  hookDetailFields,
  hooksBannerText,
  openHookEvent,
  previousHooksDialogView,
  selectHookRows,
  summarizeHookEvents,
  summarizeHookMatchers,
} from './dialogs-hooks.js';

function row(
  overrides: Partial<HooksListingRow> & { config?: HookConfig } = {},
): HooksListingRow {
  const config: HookConfig = overrides.config ?? {
    type: HookType.Command,
    command: './lint.sh',
  };
  const eventName = overrides.eventName ?? HookEventName.PreToolUse;
  return {
    eventName,
    hookKey: computeHookKey(config, eventName, overrides.matcher),
    source: HooksConfigSource.User,
    origin: 'registry',
    enabled: true,
    hookType: config.type,
    displayText: './lint.sh',
    commandText: './lint.sh',
    ...overrides,
    config,
  };
}

const settingsWith = (merged: Record<string, unknown> = {}): LoadedSettings =>
  ({
    merged,
    // The dialog reads every scope's hooks.disabled; these fixtures have none.
    forScope: () => ({ settings: {} }),
  }) as unknown as LoadedSettings;

describe('hooks dialog helpers', () => {
  it('summarizes every displayed event with its hook count', () => {
    const summaries = summarizeHookEvents([
      row(),
      row(),
      row({ eventName: HookEventName.Stop }),
    ]);

    expect(summaries.map((summary) => summary.event)).toEqual(
      DISPLAY_HOOK_EVENTS,
    );
    expect(
      summaries.find((summary) => summary.event === HookEventName.PreToolUse)
        ?.count,
    ).toBe(2);
    expect(
      summaries.find((summary) => summary.event === HookEventName.Stop)?.count,
    ).toBe(1);
  });

  it('groups an event by normalized matcher in first-seen order', () => {
    const rows = [
      row({ matcher: 'write_file' }),
      row(),
      row({ matcher: '  write_file ' }),
      row({ eventName: HookEventName.Stop }),
    ];

    expect(summarizeHookMatchers(rows, HookEventName.PreToolUse)).toEqual([
      { matcher: 'write_file', count: 2 },
      { matcher: '*', count: 1 },
    ]);
    expect(selectHookRows(rows, HookEventName.PreToolUse, '*')).toEqual([
      rows[1],
    ]);
    expect(selectHookRows(rows, HookEventName.Stop)).toEqual([rows[3]]);
  });

  it('skips the matcher step for events without matcher support', () => {
    expect(openHookEvent(HookEventName.PreToolUse)).toEqual({
      step: 'matchers',
      event: HookEventName.PreToolUse,
    });
    expect(openHookEvent(HookEventName.Stop)).toEqual({
      step: 'handlers',
      event: HookEventName.Stop,
    });
  });

  it('walks back one step at a time and closes from the event list', () => {
    const detail = {
      step: 'detail' as const,
      event: HookEventName.PreToolUse,
      matcher: '*',
      index: 0,
    };
    const handlers = previousHooksDialogView(detail);
    expect(handlers).toEqual({
      step: 'handlers',
      event: HookEventName.PreToolUse,
      matcher: '*',
    });
    const matchers = previousHooksDialogView(handlers!);
    expect(matchers).toEqual({
      step: 'matchers',
      event: HookEventName.PreToolUse,
    });
    expect(previousHooksDialogView(matchers!)).toEqual({ step: 'events' });
    expect(previousHooksDialogView({ step: 'events' })).toBeUndefined();
    expect(
      previousHooksDialogView({
        step: 'handlers',
        event: HookEventName.Stop,
      }),
    ).toEqual({ step: 'events' });
  });

  it('names the mode that turned hooks off, safe mode first', () => {
    const base = {
      rows: [],
      allDisabled: true,
      safeMode: false,
      bareMode: false,
    };
    expect(hooksBannerText({ ...base, safeMode: true, bareMode: true })).toBe(
      'Safe mode is on, so no hooks run in this session.',
    );
    expect(hooksBannerText({ ...base, bareMode: true })).toBe(
      'Bare mode is on, so no hooks run in this session.',
    );
    expect(hooksBannerText(base)).toBe(
      'All hooks are disabled by the disableAllHooks setting.',
    );
    expect(hooksBannerText({ ...base, allDisabled: false })).toBeUndefined();
  });

  it('shows timeouts in the unit each hook type reads them in', () => {
    expect(formatHookTimeout(row({ timeout: 10 }))).toBe('10 s');
    expect(formatHookTimeout(row({ timeout: 5000 }))).toBe('5000 ms');
    expect(
      formatHookTimeout(
        row({
          hookType: HookType.Http,
          timeout: 5000,
          config: { type: HookType.Http, url: 'https://h' },
        }),
      ),
    ).toBe('5000 s');
    expect(
      formatHookTimeout(
        row({
          hookType: HookType.Function,
          timeout: 50,
          config: {
            type: HookType.Function,
            callback: async () => undefined,
            errorMessage: 'x',
          },
        }),
      ),
    ).toBe('50 ms');
  });

  it('lists the matcher only for events that support one', () => {
    const toolFields = new Map(hookDetailFields(row({ matcher: 'Bash' })));
    expect(toolFields.get('Matcher:')).toBe('Bash');

    const stopFields = new Map(
      hookDetailFields(
        row({
          eventName: HookEventName.Stop,
          enabled: false,
          runsInBackground: true,
          sequential: true,
          statusMessage: 'Checking…',
          skillRoot: '/skills/review',
        }),
      ),
    );
    expect(stopFields.has('Matcher:')).toBe(false);
    expect(stopFields.get('Status:')).toBe('disabled');
    expect(stopFields.get('Options:')).toBe('runs in background, sequential');
    expect(stopFields.get('Status message:')).toBe('Checking…');
    expect(stopFields.get('Skill:')).toBe('/skills/review');
    expect(stopFields.get('Command:')).toBe('./lint.sh');
  });

  it('says why a disabled hook will not run', () => {
    const fields = new Map(
      hookDetailFields(row({ enabled: false, disabledReason: 'untrusted' })),
    );

    expect(fields.get('Status:')).toBe('disabled (folder not trusted)');
  });

  it('shows no reason for an enabled hook', () => {
    const fields = new Map(hookDetailFields(row({ enabled: true })));

    expect(fields.get('Status:')).toBe('enabled');
  });

  it('gives each disabled reason its own status text', () => {
    const reasons = [
      'bareMode',
      'safeMode',
      'allHooksDisabled',
      'untrusted',
      'pendingApproval',
      'rejected',
      'settingsDisabled',
      'registryDisabled',
      'autoMuted',
    ] as const;
    const texts = reasons.map((disabledReason) =>
      new Map(hookDetailFields(row({ enabled: false, disabledReason }))).get(
        'Status:',
      ),
    );

    expect(texts).toEqual([
      'disabled (bare mode)',
      'disabled (safe mode)',
      'disabled (disableAllHooks)',
      'disabled (folder not trusted)',
      'disabled (not approved)',
      'disabled (rejected)',
      'disabled (persistently disabled in settings)',
      'disabled (turned off for this session)',
      'disabled (auto-muted after repeated failures)',
    ]);
    expect(new Set(texts).size).toBe(reasons.length);
  });

  it('includes the stable hookKey, plus mute and non-ok health diagnostics in detail fields', () => {
    const baseRow = row({
      hookKey: 'v1:PreToolUse:Bash:0ae4d415c175df71',
      health: { status: 'ok' },
    });
    const baseFields = new Map(hookDetailFields(baseRow));
    expect(baseFields.get('Key:')).toBe('v1:PreToolUse:Bash:0ae4d415c175df71');
    expect(baseFields.has('Mute:')).toBe(false);
    expect(baseFields.has('Health:')).toBe(false);

    const brokenRow = row({
      hookKey: 'v1:PreToolUse:Bash:0ae4d415c175df71',
      enabled: false,
      disabledReason: 'autoMuted',
      muteMessage: 'Hook auto-muted for this session.',
      health: {
        status: 'broken',
        code: 'missing_script',
        message: 'Script not found: /missing.sh',
      },
    });
    const brokenFields = new Map(hookDetailFields(brokenRow));
    expect(brokenFields.get('Key:')).toBe(
      'v1:PreToolUse:Bash:0ae4d415c175df71',
    );
    expect(brokenFields.get('Mute:')).toBe('Hook auto-muted for this session.');
    expect(brokenFields.get('Health:')).toBe('Script not found: /missing.sh');
  });
});

function baseKeyEvent(overrides: Record<string, unknown> = {}) {
  return {
    name: 'a',
    sequence: 'a',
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

function configWith(options: {
  entries?: Array<{
    config: HookConfig;
    eventName: HookEventName;
    matcher?: string;
    enabled?: boolean;
  }>;
  disableAll?: boolean;
}): Config {
  const hookSystem = {
    getAllHooks: () =>
      (options.entries ?? []).map((entry) => ({
        source: HooksConfigSource.User,
        enabled: true,
        ...entry,
      })),
    getSessionHooksManager: () => ({ getAllSessionHooks: () => [] }),
  };
  return {
    getHookSystem: () => hookSystem,
    getDisableAllHooks: () => options.disableAll ?? false,
    isSafeMode: () => false,
    getBareMode: () => false,
    getSessionId: () => 'session-1',
    isTrustedFolder: () => true,
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
    getExtensions: () => [],
  } as unknown as Config;
}

describe('OpenTuiHooksDialog', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it('charges the footer hint the rows it wraps into at a narrow width', () => {
    // At a 38-column terminal the 31-column events footer wraps to two rows
    // and the settings note to two more: the measured chrome pays them, so a
    // fifteen-row region leaves the events list two rows, where a flat count
    // would have painted more and grown the frame past the region.
    mocks.state.width = 38;
    render(
      <OpenTuiHooksDialog
        config={configWith({})}
        settings={settingsWith()}
        onClose={vi.fn()}
        availableTerminalHeight={15}
      />,
    );

    expect(screen.getByText(DISPLAY_HOOK_EVENTS[0]!)).toBeTruthy();
    expect(screen.getByText(DISPLAY_HOOK_EVENTS[1]!)).toBeTruthy();
    expect(screen.queryByText(DISPLAY_HOOK_EVENTS[2]!)).toBeNull();
  });

  it('drills from an event through its matcher to a hook and back out', async () => {
    const onClose = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.PreToolUse,
              matcher: 'run_shell_command',
              config: {
                type: HookType.Command,
                command: './guard.sh',
                timeout: 10,
              },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('PreToolUse')).toBeTruthy();
    expect(screen.getByText(/^\s*\(1\)$/)).toBeTruthy();

    await press('return');
    expect(screen.getByText('PreToolUse - Matchers')).toBeTruthy();
    expect(screen.getByText('run_shell_command')).toBeTruthy();

    await press('return');
    expect(screen.getByText('[command] ./guard.sh')).toBeTruthy();

    await press('return');
    expect(screen.getByText('Hook details')).toBeTruthy();
    expect(screen.getByText('10 s')).toBeTruthy();

    await press('escape');
    expect(screen.getByText('[command] ./guard.sh')).toBeTruthy();
    await press('escape');
    expect(screen.getByText('PreToolUse - Matchers')).toBeTruthy();
    await press('escape');
    expect(screen.getByText(/^\s*\(1\)$/)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    await press('escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('opens a hook list straight away for an event without matchers', async () => {
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.Stop,
              config: { type: HookType.Command, command: './verify.sh' },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={vi.fn()}
      />,
    );

    const stopIndex = DISPLAY_HOOK_EVENTS.indexOf(HookEventName.Stop);
    for (let i = 0; i < stopIndex; i++) await press('down');
    await press('return');

    expect(screen.queryByText('Stop - Matchers')).toBeNull();
    expect(screen.getByText('[command] ./verify.sh')).toBeTruthy();
  });

  it('windows the event list to the region, so Enter only opens a painted row', async () => {
    // The constant twelve-row window overran a short region: the clip took
    // the tail while the cursor kept walking it. At a fifteen-row region the
    // chrome (frame, title, the one-row settings note, margins, footer)
    // leaves the list five rows, two of them spent on the scroll arrows — so
    // exactly three events paint.
    render(
      <OpenTuiHooksDialog
        config={configWith({})}
        settings={settingsWith()}
        onClose={vi.fn()}
        availableTerminalHeight={15}
      />,
    );

    expect(screen.getByText(DISPLAY_HOOK_EVENTS[0]!)).toBeTruthy();
    expect(screen.getByText(DISPLAY_HOOK_EVENTS[1]!)).toBeTruthy();
    expect(screen.getByText(DISPLAY_HOOK_EVENTS[2]!)).toBeTruthy();
    expect(screen.queryByText(DISPLAY_HOOK_EVENTS[3]!)).toBeNull();

    // The window follows the cursor: three downs bring the fourth event into
    // the window, and Enter opens exactly that event's step.
    await press('down');
    await press('down');
    await press('down');
    expect(screen.getByText(DISPLAY_HOOK_EVENTS[3]!)).toBeTruthy();
    await press('return');
    // The settings note only renders on the events step; its absence is the
    // navigation tell.
    expect(
      screen.queryByText(/To add or modify hooks, edit settings\.json/),
    ).toBeNull();
    // And the opened step is the painted row's: the fourth event has no
    // matchers, so its handlers header is the bare event name. An Enter that
    // committed the wrong row (say items[0]) would show the first event's
    // matchers header instead.
    expect(screen.getByText(DISPLAY_HOOK_EVENTS[3]!)).toBeTruthy();
    expect(
      screen.queryByText(new RegExp(`${DISPLAY_HOOK_EVENTS[0]!} - `)),
    ).toBeNull();
  });

  it('clips a wrapping handler label to the one row the window charges for it', async () => {
    // Each list row is charged one physical row in the window budget; an
    // unclipped handler label wraps to two or three rows at this width and
    // the frame paints past the window it paid for. The label column here is
    // 92 - 2 (indicator) - 3 (number column) = 87 columns.
    const longCommand = 'x'.repeat(200);
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.Stop,
              config: { type: HookType.Command, command: longCommand },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={vi.fn()}
      />,
    );

    // Stop has no matchers, so Enter on the event opens its handler list.
    const stopIndex = DISPLAY_HOOK_EVENTS.indexOf(HookEventName.Stop);
    for (let i = 0; i < stopIndex; i++) await press('down');
    await press('return');

    expect(screen.queryByText(`[command] ${'x'.repeat(200)}`)).toBeNull();
    expect(screen.getByText(`[command] ${'x'.repeat(77)}`)).toBeTruthy();
  });

  it('charges the handlers header the rows it wraps into', async () => {
    // The header interpolates the user-supplied matcher: at this width the
    // 200-column matcher wraps the header to four rows and the description
    // adds one, so the chrome is 8 + 1 + 5 = 14 and the region-16 window pays
    // two rows — not the four a flat two-row header charge would paint.
    const entries: Array<{
      eventName: HookEventName;
      matcher: string;
      config: HookConfig;
    }> = ['./a.sh', './b.sh', './c.sh'].map((command) => ({
      eventName: HookEventName.PreToolUse,
      matcher: 'm'.repeat(200),
      config: { type: HookType.Command, command },
    }));
    render(
      <OpenTuiHooksDialog
        config={configWith({ entries })}
        settings={settingsWith()}
        onClose={vi.fn()}
        availableTerminalHeight={16}
      />,
    );

    await press('return'); // PreToolUse (first event) → matchers step
    await press('return'); // the single matcher → handlers step

    expect(screen.getByText('[command] ./a.sh')).toBeTruthy();
    expect(screen.getByText('[command] ./b.sh')).toBeTruthy();
    expect(screen.queryByText('[command] ./c.sh')).toBeNull();
  });

  it('windows matchers and commits the visible final selection', async () => {
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: Array.from({ length: 12 }, (_, index) => ({
            eventName: HookEventName.PreToolUse,
            matcher: `matcher-${index}`,
            config: { type: HookType.Command, command: './lint.sh' },
          })),
        })}
        settings={settingsWith()}
        onClose={vi.fn()}
        availableTerminalHeight={15}
      />,
    );
    await press('return');
    expect(screen.getByText('matcher-2')).toBeTruthy();
    expect(screen.queryByText('matcher-3')).toBeNull();
    for (let index = 0; index < 11; index++) await press('down');
    expect(screen.getByText('matcher-11')).toBeTruthy();
    await press('return');
    expect(screen.getByText('PreToolUse - Matcher: matcher-11')).toBeTruthy();
    await press('escape');
    await press('escape');
    expect(screen.getByText('PreToolUse')).toBeTruthy();
  });

  it('retains a selectable row at a one-row region and walks back from details', async () => {
    const onClose = vi.fn();
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.PreToolUse,
              matcher: 'Read',
              config: { type: HookType.Command, command: 'HEAD\nMIDDLE\nTAIL' },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={onClose}
        availableTerminalHeight={1}
      />,
    );
    expect(screen.queryByText('Hooks')).toBeNull();
    for (
      let i = 0;
      i < DISPLAY_HOOK_EVENTS.indexOf(HookEventName.PreToolUse);
      i++
    ) {
      await press('down');
    }
    await press('return');
    expect(screen.getByText('Read')).toBeTruthy();
    await press('return');
    await press('return');
    expect(screen.queryByText('Hook details')).toBeNull();
    expect(screen.getByText('Event:')).toBeTruthy();
    expect(screen.getByText('HEAD')).toBeTruthy();
    expect(screen.getByText('MIDDLE')).toBeTruthy();
    expect(screen.getByText('TAIL')).toBeTruthy();
    for (let i = 0; i < 4; i++) await press('escape');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('clips a wrapping matcher name to the one row the window charges for it', async () => {
    const longMatcher = 'm'.repeat(200);
    render(
      <OpenTuiHooksDialog
        config={configWith({
          entries: [
            {
              eventName: HookEventName.PreToolUse,
              matcher: longMatcher,
              config: { type: HookType.Command, command: './lint.sh' },
            },
          ],
        })}
        settings={settingsWith()}
        onClose={vi.fn()}
      />,
    );

    await press('return'); // PreToolUse is the first event → matchers step

    expect(screen.queryByText('m'.repeat(200))).toBeNull();
    expect(screen.getByText('m'.repeat(87))).toBeTruthy();
  });

  it('says so when an event has no hooks', async () => {
    render(
      <OpenTuiHooksDialog
        config={configWith({})}
        settings={settingsWith()}
        onClose={vi.fn()}
      />,
    );

    await press('return');

    expect(
      screen.getByText('No hooks configured for this event.'),
    ).toBeTruthy();
  });

  it('shows the disabled banner and a caller notice', () => {
    render(
      <OpenTuiHooksDialog
        config={configWith({ disableAll: true })}
        settings={settingsWith()}
        onClose={vi.fn()}
        notice="Hook registry reloaded."
      />,
    );

    expect(
      screen.getByText(
        'All hooks are disabled by the disableAllHooks setting.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Hook registry reloaded.')).toBeTruthy();
  });

  it('falls back to the settings switch when there is no config', () => {
    render(
      <OpenTuiHooksDialog
        settings={settingsWith({ disableAllHooks: true })}
        onClose={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        'All hooks are disabled by the disableAllHooks setting.',
      ),
    ).toBeTruthy();
  });
});
