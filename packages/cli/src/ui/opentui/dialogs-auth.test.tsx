/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Component wiring tests for the OpenTUI /auth dialog (#57). The native
 * renderer (Bun/FFI) is exercised by the separate PTY gate; here the OpenTUI
 * hooks/jsx runtime are replaced with fakes (same harness as
 * input-prompt.test.tsx) so the tests verify what the dialog guarantees:
 *
 *  - the main menu renders the four top-level entries (ink AuthDialog
 *    parity) and Esc is blocked while unauthenticated;
 *  - main → sub-menu navigation and back follow the ink view stack;
 *  - the custom-provider wizard walks the full seven-step flow
 *    (protocol → api → baseUrl → apiKey → models → advancedConfig → review) and
 *    the final Enter drives the same install-plan write path as ink's
 *    useAuth.handleProviderSubmit (buildInstallPlan → applyProviderInstall
 *    Plan → feedback + close);
 *  - a rejected install plan surfaces the error and keeps the dialog open.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { C } from './theme.js';

const mocks = vi.hoisted(() => {
  const state = {
    inputHandlers: [] as Array<(sequence: string) => boolean>,
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    pasteHandlers: [] as Array<(event: unknown) => void>,
    width: 100,
  };
  const renderer = {
    addInputHandler(handler: (sequence: string) => boolean) {
      state.inputHandlers.push(handler);
    },
    removeInputHandler(handler: (sequence: string) => boolean) {
      const index = state.inputHandlers.indexOf(handler);
      if (index >= 0) state.inputHandlers.splice(index, 1);
    },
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
      if (type === 'box' || type === 'text' || type === 'span') {
        // Preserve colors for software-cursor and inline-tag assertions.
        const bg = (config as { bg?: string }).bg;
        const fg = (config as { fg?: string }).fg;
        // `flexShrink` comes through too so the frame's shrink behaviour is
        // assertable without booting the native renderer.
        const flexShrink = (config as { flexShrink?: number }).flexShrink;
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? null : { key }),
            ...((config as { id?: string }).id
              ? { 'data-screen-reader-id': (config as { id?: string }).id }
              : null),
            ...(bg === undefined ? null : { 'data-bg': bg }),
            ...(fg === undefined ? null : { 'data-fg': fg }),
            ...((config as { id?: string }).id ===
            'screen-reader-protected-input'
              ? { 'data-screen-reader-protected': true }
              : null),
            ...(flexShrink === undefined
              ? null
              : { 'data-flex-shrink': flexShrink }),
          },
          children,
        );
      }
      const element = React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
      if (typeof type === 'function' && type.name === 'FieldText') {
        return React.createElement(
          'span',
          { key, 'data-field-text': '' },
          element,
        );
      }
      return element;
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, renderer, buildJsxRuntime };
});

const subscription = vi.hoisted(() => ({
  state: {
    status: 'waiting',
  } as import('../auth/use-subscription.js').SubscriptionState,
  email: 'real@example.com',
  deviceAuth: {
    verification_uri_complete:
      'https://chat.qwen.ai/authorize?user_code=REAL-CODE&client=cli&entry=qwen_code&paywallScene=cli',
  },
  checking: false,
  connecting: false,
  connectionError: undefined as string | undefined,
  modelSelectionRequired: false,
  connect: vi.fn(),
  canCheckAgain: false,
  openPlans: vi.fn(),
  checkAgain: vi.fn(),
  switchAccount: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('../auth/use-subscription.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/use-subscription.js')>()),
  useSubscription: () => subscription,
}));

const core = vi.hoisted(() => ({
  applyProviderInstallPlan: vi.fn(),
  discoverProviderModels: vi.fn(),
  logAuth: vi.fn(),
}));

vi.mock('@opentui/react', () => ({
  useKeyboard: (handler: (key: unknown) => void) => {
    mocks.state.keyboardHandlers.push(handler);
  },
  usePaste: (handler: (event: unknown) => void) => {
    mocks.state.pasteHandlers.push(handler);
  },
  useRenderer: () => mocks.renderer,
  useTerminalDimensions: () => ({ width: mocks.state.width, height: 40 }),
}));

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));
vi.mock('@qwen-code/serve/support/config/loadedSettingsAdapter.js', () => ({
  createLoadedSettingsAdapter: () => ({}),
  getRawModelProviders: () => ({}),
}));
vi.mock('@qwen-code/qwen-code-core/providers/install.js', () => ({
  applyProviderInstallPlan: core.applyProviderInstallPlan,
}));
vi.mock('@qwen-code/qwen-code-core/providers/model-discovery.js', () => ({
  discoverProviderModels: core.discoverProviderModels,
}));
vi.mock(
  '@qwen-code/qwen-code-core/telemetry/loggers.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/telemetry/loggers.js')
    >()),
    logAuth: core.logAuth,
  }),
);

import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { codingPlanProvider } from '@qwen-code/qwen-code-core/providers/presets/alibaba-coding-plan.js';
import { minimaxProvider } from '@qwen-code/qwen-code-core/providers/presets/minimax.js';
import * as providerConfig from '@qwen-code/qwen-code-core/providers/provider-config.js';
import { ICON, SPINNER_FRAMES, SPINNER_INTERVAL_MS } from '../constants.js';
import { OpenTuiAuthDialog } from './dialogs-auth.js';
import { setLanguageAsync } from '../../i18n/index.js';
import * as providerSetupFlow from '../auth/useProviderSetupFlow.js';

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

function lastKeyboardHandler(): (key: unknown) => void {
  const handler = mocks.state.keyboardHandlers.at(-1);
  if (!handler) throw new Error('no keyboard handler registered');
  return handler;
}

async function press(
  name: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const handler = lastKeyboardHandler();
  await act(async () => {
    handler(baseKeyEvent({ name, sequence: name, ...overrides }));
  });
}

/**
 * The cell the software cursor is drawn on, or null with no focused field. The
 * jsdom harness keeps the earlier renders of one row mounted beside the live one
 * (the native renderer does not), so the newest cell is the last.
 */
function cursorCell(): HTMLElement | null {
  const cells = document.querySelectorAll<HTMLElement>('[data-bg]');
  return cells[cells.length - 1] ?? null;
}

async function typeText(text: string): Promise<void> {
  // One act per character: the flow state lives in React state, so each
  // keystroke must flush a render before the next handler closure is fresh.
  for (const char of text) {
    await act(async () => {
      const handler = lastKeyboardHandler();
      handler(baseKeyEvent({ name: char, sequence: char }));
    });
  }
}

/** Every character in one act, as a burst out of a single pty read arrives. */
async function typeBatched(text: string): Promise<void> {
  const handler = lastKeyboardHandler();
  await act(async () => {
    for (const char of text) {
      handler(baseKeyEvent({ name: char, sequence: char }));
    }
  });
}

async function pressEsc(): Promise<boolean> {
  const handlers = [...mocks.state.inputHandlers].reverse();
  if (!handlers.length) throw new Error('no raw input handler registered');
  let consumed = false;
  await act(async () => {
    consumed = handlers.some((handler) => handler('\x1b'));
  });
  return consumed;
}

interface FakePasteEvent {
  type: 'paste';
  bytes: Uint8Array;
  preventDefault: ReturnType<typeof vi.fn>;
  stopPropagation: ReturnType<typeof vi.fn>;
}

function makePasteEvent(text: string): FakePasteEvent {
  return {
    type: 'paste',
    bytes: new TextEncoder().encode(text),
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}

/** Dispatch one bracketed paste to the most recently mounted input. */
async function pasteText(text: string): Promise<FakePasteEvent> {
  const handler = mocks.state.pasteHandlers.at(-1);
  if (!handler) throw new Error('no paste handler registered');
  const event = makePasteEvent(text);
  await act(async () => {
    handler(event);
  });
  return event;
}

function createMockConfig(authType?: AuthType): Config {
  return {
    isBrowserLaunchSuppressed: () => false,
    getScreenReader: () => false,
    getAuthType: vi.fn(() => authType),
    getContentGeneratorConfig: vi.fn(() => ({})),
    getModelsConfig: vi.fn(() => ({
      syncAfterAuthRefresh: vi.fn(),
    })),
    reloadModelProvidersConfig: vi.fn(),
    syncModelSelection: vi.fn(),
    refreshAuth: vi.fn(),
  } as unknown as Config;
}

function createMockSettings(
  merged: Record<string, unknown> = {},
): LoadedSettings {
  return {
    merged: { env: {}, modelProviders: {}, ...merged },
    forScope: () => ({ settings: {}, path: '', originalSettings: {} }),
  } as unknown as LoadedSettings;
}

function renderDialog(overrides?: {
  authType?: AuthType;
  openedViaCommand?: boolean;
  initialError?: string;
  merged?: Record<string, unknown>;
  availableTerminalHeight?: number;
}) {
  const onClose = vi.fn();
  const notify = vi.fn();
  const config = createMockConfig(overrides?.authType);
  const settings = createMockSettings(overrides?.merged);
  const view = (availableTerminalHeight?: number) => (
    <OpenTuiAuthDialog
      config={config}
      settings={settings}
      onClose={onClose}
      notify={notify}
      initialError={overrides?.initialError}
      openedViaCommand={overrides?.openedViaCommand}
      availableTerminalHeight={availableTerminalHeight}
    />
  );
  const rendered = render(view(overrides?.availableTerminalHeight));
  return {
    onClose,
    notify,
    config,
    /** Re-render the same dialog against a new region height. */
    rerenderAt: (availableTerminalHeight: number) =>
      rendered.rerender(view(availableTerminalHeight)),
  };
}

async function runCustomProviderToModels(
  protocol: AuthType = AuthType.USE_OPENAI,
  responses = false,
): Promise<{
  onClose: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
}> {
  const { onClose, notify } = renderDialog();
  await press('down');
  await press('down');
  await press('down');
  await press('down');
  await press('return'); // main: CUSTOM_PROVIDER → provider-setup (protocol)
  if (protocol !== AuthType.USE_OPENAI) await press('down');
  if (protocol === AuthType.USE_GEMINI) await press('down');
  await press('return');
  if (protocol === AuthType.USE_OPENAI) {
    if (responses) await press('down');
    await press('return');
  }
  await typeText('https://api.example.com/v1');
  await press('return'); // baseUrl → apiKey
  expect(
    document.querySelector('[data-screen-reader-protected]'),
  ).not.toBeNull();
  await typeText('sk-test');
  await press('return'); // apiKey → models
  return { onClose, notify };
}

/** Drive main → Custom Provider → through the full seven-step wizard. */
async function runCustomProviderFlow() {
  const result = await runCustomProviderToModels();
  await typeText('model-1, model-2');
  await press('return'); // models → advancedConfig
  await press('return'); // advancedConfig: skip → review
  return result;
}

/**
 * Drive main → Third-party → DeepSeek to its model-IDs step, and type into the
 * custom-ID field. Models is the terminal step of every preset flow, so the
 * Enter that leaves it fires the install rather than another step.
 */
async function runPresetFlowToTerminalModels(): Promise<void> {
  renderDialog();
  await press('down');
  await press('down');
  await press('down'); // main: THIRD_PARTY_PROVIDERS
  await press('return'); // → thirdparty-select, DeepSeek on top
  await press('return'); // DeepSeek → apiKey
  await typeText('sk-test');
  await press('return'); // apiKey → models (custom-ID input focused)
  await typeText('mod');
}

describe('OpenTuiAuthDialog (#57 onboarding flow)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    mocks.state.width = 100;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.discoverProviderModels.mockReset().mockResolvedValue(null);
    core.logAuth.mockReset();
  });

  it.each([
    [AuthType.USE_OPENAI, false, 'openai'],
    [AuthType.USE_OPENAI, true, 'openai-responses'],
    [AuthType.USE_ANTHROPIC, false, 'anthropic'],
  ] as const)(
    'discovers custom %s (Responses: %s) and cancels stale results',
    async (protocol, responses, expected) => {
      let resolve!: (models: Array<{ id: string }>) => void;
      core.discoverProviderModels.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      await runCustomProviderToModels(protocol, responses);
      expect(screen.getByText('Loading models from provider…')).toBeTruthy();
      expect(
        screen.queryByText('Enter model IDs separated by commas.'),
      ).toBeNull();
      expect(core.discoverProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: expected,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          maxRedirects: 0,
          signal: expect.any(AbortSignal),
        }),
      );
      const signal = core.discoverProviderModels.mock.calls[0][0]
        .signal as AbortSignal;
      await pressEsc();
      expect(signal.aborted).toBe(true);
      await act(async () => {
        resolve([{ id: 'late-model' }]);
      });
      expect(screen.getByText(/API Key$/)).toBeTruthy();
      expect(screen.queryByText(/late-model/)).toBeNull();
      expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
    },
  );

  it('searches discovered models, restores submitted selections and saves only confirmed IDs', async () => {
    core.discoverProviderModels.mockResolvedValue([
      { id: 'alpha' },
      { id: 'beta' },
    ]);
    const build = vi.spyOn(providerConfig, 'buildInstallPlan');
    await runCustomProviderToModels();
    expect(
      screen.getByText('Models · from the provider · 0 checked'),
    ).toBeTruthy();
    await typeText('manual-id');
    await press('tab');
    await typeText('beta');
    expect(screen.queryByText(/^alpha(\s|$)/)).toBeNull();
    await press('down');
    await press('space');
    expect(
      screen.getByText('Models · from the provider · 1 checked'),
    ).toBeTruthy();
    expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
    await press('return');
    await pressEsc();
    expect(core.discoverProviderModels).toHaveBeenCalledTimes(2);
    expect(
      screen.getByText('Models · from the provider · 1 checked'),
    ).toBeTruthy();
    await press('tab');
    await press('tab');
    await press('down');
    await press('space');
    expect(
      screen.getByText('Models · from the provider · 0 checked'),
    ).toBeTruthy();
    await press('return');
    await press('return');
    expect(screen.getByText(/Review$/)).toBeTruthy();
    expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
    await press('return');
    await vi.waitFor(() =>
      expect(core.applyProviderInstallPlan).toHaveBeenCalledOnce(),
    );
    expect(build.mock.calls.at(-1)?.[1]?.modelIds).toEqual(['manual-id']);
  });

  it('discards unconfirmed discovery edits on back and keeps manual entry after failure', async () => {
    core.discoverProviderModels
      .mockResolvedValueOnce([{ id: 'discard-me' }])
      .mockResolvedValueOnce(null);
    const build = vi.spyOn(providerConfig, 'buildInstallPlan');
    await runCustomProviderToModels();
    await typeText('unsaved-id');
    await press('tab');
    await press('tab');
    await press('space');
    await pressEsc();
    await press('return');
    expect(screen.queryByText(/unsaved-id/)).toBeNull();
    expect(screen.queryByText(/discard-me/)).toBeNull();
    expect(
      screen.getByText('Could not list models. Enter model IDs manually.'),
    ).toBeTruthy();
    expect(
      screen.getByText('Enter model IDs separated by commas.'),
    ).toBeTruthy();
    await typeText('fallback-model');
    await press('return');
    await press('return');
    await press('return');
    await vi.waitFor(() =>
      expect(core.applyProviderInstallPlan).toHaveBeenCalledOnce(),
    );
    expect(build.mock.calls.at(-1)?.[1]?.modelIds).toEqual(['fallback-model']);
  });

  it('clears model validation on edit without committing the discovery draft', async () => {
    core.discoverProviderModels.mockResolvedValue([{ id: 'alpha' }]);
    await runCustomProviderToModels();
    await press('return');
    expect(screen.getByText('Model IDs cannot be empty.')).toBeTruthy();
    await typeText('unsaved-id');
    expect(screen.queryByText('Model IDs cannot be empty.')).toBeNull();
    await pressEsc();
    await press('return');
    expect(screen.queryByText(/unsaved-id/)).toBeNull();
    expect(
      screen.getByText('Models · from the provider · 0 checked'),
    ).toBeTruthy();
    expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
  });

  it('keeps custom Gemini manual without discovery', async () => {
    await runCustomProviderToModels(AuthType.USE_GEMINI);
    expect(core.discoverProviderModels).not.toHaveBeenCalled();
    expect(
      screen.getByText('Enter model IDs separated by commas.'),
    ).toBeTruthy();
  });

  it.each([true, false])(
    'preserves built-in preset defaults (discovered: %s)',
    async (discovered) => {
      const preset = codingPlanProvider;
      const known = preset.models![0]!;
      core.discoverProviderModels.mockResolvedValue(
        discovered ? [known, { id: 'new-remote' }] : null,
      );
      const build = vi.spyOn(providerConfig, 'buildInstallPlan');
      renderDialog();
      await press('down');
      await press('down');
      await press('return');
      await press('return');
      await press('return');
      await typeText('sk-sp-test');
      await press('return');
      expect(core.discoverProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: 'openai',
          staticModels: preset.models,
        }),
      );
      expect(core.discoverProviderModels.mock.calls[0][0]).not.toHaveProperty(
        'maxRedirects',
      );
      expect(
        screen.getByText(
          discovered
            ? 'Models · from the provider · 1 checked'
            : /provider list unavailable, showing built-ins/,
        ),
      ).toBeTruthy();
      expect(core.applyProviderInstallPlan).not.toHaveBeenCalled();
      await press('return');
      await vi.waitFor(() =>
        expect(core.applyProviderInstallPlan).toHaveBeenCalledOnce(),
      );
      expect(build.mock.calls.at(-1)?.[1]?.modelIds).toEqual(
        discovered ? [known.id] : preset.models!.map((model) => model.id),
      );
    },
  );

  it('renders the main menu with the five top-level options', () => {
    renderDialog();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();
    expect(screen.getByText('QwenCloud')).toBeTruthy();
    expect(screen.getByText('Alibaba ModelStudio')).toBeTruthy();
    expect(screen.getByText('Third-party Providers')).toBeTruthy();
    expect(screen.getByText('Custom Provider')).toBeTruthy();
  });

  it.each([
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://api.deepseek.com',
  ])(
    'starts on the subscription entry with active provider %s',
    async (baseUrl) => {
      const config = createMockConfig(AuthType.USE_OPENAI);
      vi.mocked(config.getContentGeneratorConfig).mockReturnValue({
        authType: AuthType.USE_OPENAI,
        model: 'test-model',
        baseUrl,
      });
      render(
        <OpenTuiAuthDialog
          config={config}
          settings={createMockSettings()}
          onClose={vi.fn()}
        />,
      );
      await press('return');
      expect(screen.getByText('Waiting for sign-in…')).toBeTruthy();
    },
  );

  it('keeps the sign-in waiting spinner on the live lane, not the scrollback', async () => {
    const config = createMockConfig(AuthType.USE_OPENAI);
    vi.mocked(config.getContentGeneratorConfig).mockReturnValue({
      authType: AuthType.USE_OPENAI,
      model: 'test-model',
      baseUrl: 'https://api.deepseek.com',
    });
    render(
      <OpenTuiAuthDialog
        config={config}
        settings={createMockSettings()}
        onClose={vi.fn()}
      />,
    );
    await press('return');
    expect(
      document.querySelector(
        '[data-screen-reader-id="screen-reader-live-auth-waiting"]',
      )?.textContent,
    ).toContain('Waiting for sign-in…');
  });

  it('blocks Esc on the main view while unauthenticated', async () => {
    const { onClose } = renderDialog();
    const consumed = await pressEsc();
    expect(consumed).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.getByText(/You must connect a provider to proceed/),
    ).toBeTruthy();
  });

  it('closes via Esc on the main view when authenticated', async () => {
    const { onClose } = renderDialog({ authType: AuthType.USE_OPENAI });
    await pressEsc();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes a command-opened dialog after logout without authenticating', async () => {
    const { onClose, config } = renderDialog({ openedViaCommand: true });
    await pressEsc();
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText(/You must connect a provider/)).toBeNull();
    expect(config.getAuthType()).toBeUndefined();
    expect(config.refreshAuth).not.toHaveBeenCalled();
  });

  it('returns to the main menu before dismissing a command-opened dialog', async () => {
    const { onClose } = renderDialog({ openedViaCommand: true });
    await press('down');
    await press('return');
    await pressEsc();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    await pressEsc();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes via Esc when the error was seeded from boot (R2-1)', async () => {
    // A startup login failure seeds the message before mount; the swallow is
    // for errors the dialog arms itself, so Esc must still close.
    const { onClose } = renderDialog({
      authType: AuthType.QWEN_OAUTH,
      initialError: 'Failed to login',
    });
    await pressEsc();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes via Esc when boot failed before any auth type existed (R2-1)', async () => {
    // With no auth type the unauthenticated arm would overwrite the boot
    // diagnostic with the must-connect message and wedge the dialog shut:
    // Esc must close instead.
    const { onClose } = renderDialog({ initialError: 'Boot failed' });
    const consumed = await pressEsc();
    expect(consumed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/You must connect a provider/)).toBeNull();
  });

  it('navigates main → sub-menu and back with Esc', async () => {
    const { onClose } = renderDialog();
    await press('down');
    await press('down');
    await press('return'); // main: Alibaba ModelStudio → alibaba-select
    expect(
      screen.getByText('Alibaba ModelStudio · Access Method'),
    ).toBeTruthy();
    await pressEsc(); // back to main
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('opens the main-menu entry the arrows of one read reached (#122)', async () => {
    renderDialog();
    const handler = lastKeyboardHandler();
    await act(async () => {
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
    });
    // Four downs land on Custom Provider. The cursor the handler was registered
    // with still pointed at the subscription entry.
    expect(screen.getByText('OpenAI-compatible')).toBeTruthy();
    expect(screen.queryByText(/Access Method/)).toBeNull();
  });

  it('wraps the main-menu cursor from the first row to the last (#160)', async () => {
    renderDialog();
    // ink builds this list on DescriptiveRadioButtonSelect, whose useSelectionList
    // steps modulo the row count; a clamp would stay on QwenCloud and
    // Enter would open the access-method sub-menu instead.
    await press('up');
    await press('return');
    expect(screen.getByText('OpenAI-compatible')).toBeTruthy();
    expect(screen.queryByText(/Access Method/)).toBeNull();
  });

  it('wraps the main-menu cursor from the last row to the first (#160)', async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return');
    expect(screen.getByText('Waiting for sign-in…')).toBeTruthy();
  });

  it('keeps authentication open when only service models were saved', async () => {
    const servicePlan = providerConfig.buildInstallPlan(minimaxProvider, {
      baseUrl: providerConfig.resolveBaseUrl(minimaxProvider),
      apiKey: 'test-image',
      modelIds: ['image-01'],
    });
    const build = vi
      .spyOn(providerConfig, 'buildInstallPlan')
      .mockReturnValue(servicePlan);
    try {
      const { onClose, notify } = await runCustomProviderFlow();
      await press('return');
      await vi.waitFor(() =>
        expect(
          screen.getByText(
            'Service models saved. Configure a conversation model to start chatting.',
          ),
        ).toBeTruthy(),
      );
      expect(onClose).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(core.logAuth).not.toHaveBeenCalled();
    } finally {
      build.mockRestore();
    }
  });

  it('walks the custom-provider wizard and submits the install plan', async () => {
    const { onClose, notify } = await runCustomProviderFlow();
    // review: step title reflects the last step before saving
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
    await press('return'); // save

    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    });
    expect(core.logAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'success' }),
    );
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Successfully configured'),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('offers and saves Responses within the OpenAI custom-provider choice', async () => {
    const { onClose } = renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return');
    expect(screen.getByText('OpenAI-compatible')).toBeTruthy();
    expect(screen.queryByText('OpenAI Responses')).toBeNull();
    expect(screen.getByText('Anthropic-compatible')).toBeTruthy();
    expect(screen.getByText('Gemini-compatible')).toBeTruthy();
    await press('return');
    expect(screen.getByText('Chat Completions')).toBeTruthy();
    expect(screen.getByText('Responses')).toBeTruthy();
    await press('down');
    await press('return');
    await typeText('https://api.example.com/v1');
    await press('return');
    await typeText('sk-test');
    await press('return');
    await typeText('responses-model');
    await press('return');
    await press('return');
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
    await press('return');
    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    });
    expect(core.applyProviderInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ authType: AuthType.USE_OPENAI_RESPONSES }),
      expect.anything(),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('reopens a saved Responses install with the API step on Responses', async () => {
    // Custom Provider prefills the saved ids, so the API step must open on
    // the saved wire or Save restamps them onto Chat Completions (ink parity).
    const { onClose } = renderDialog({
      merged: {
        modelProviders: {
          openai: [
            {
              id: 'm1',
              baseUrl: 'https://gw.example/v1',
              envKey: 'QWEN_CUSTOM_API_KEY_X',
              wireApi: 'responses',
            },
          ],
        },
      },
    });
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol
    await press('return'); // protocol: OpenAI-compatible → API
    // The parity RadioList gives the marker its own cell, so read it off the row.
    const markerOf = (label: string) =>
      screen.getByText(label).parentElement?.parentElement?.firstChild
        ?.textContent;
    expect(markerOf('Responses')).toBe('›');
    expect(markerOf('Chat Completions')).toBe(' ');
    await press('return'); // API: keep the saved Responses route → baseUrl
    await typeText('https://gw.example/v1');
    await press('return'); // baseUrl → apiKey
    await typeText('sk-test');
    await press('return'); // apiKey → models (prefilled with m1)
    await press('return'); // models → advancedConfig
    await press('return'); // advancedConfig → review
    await press('return'); // save
    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    });
    expect(core.applyProviderInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ authType: AuthType.USE_OPENAI_RESPONSES }),
      expect.anything(),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('surfaces the model-ids error on empty submit (ink modelIdsError parity)', async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol
    await press('return'); // protocol: OpenAI-compatible → API selection
    await press('return'); // API: Chat Completions → baseUrl input
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom input focused)
    await press('return'); // empty submit → flow sets modelIdsError
    expect(screen.getByText(/Model IDs cannot be empty/)).toBeTruthy();
    // the error is non-fatal: the step stays mounted
    expect(
      screen.getByText(/Enter model IDs separated by commas/),
    ).toBeTruthy();
  });

  it("renders ink's no-recommendations branch for a provider without models", async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol
    await press('return'); // protocol: OpenAI-compatible → API selection
    await press('return'); // API: Chat Completions → baseUrl input
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey
    await typeText('sk-test');
    await press('return'); // apiKey → models
    // The row is composed of several spans (`> ` prefix plus the placeholder's
    // cursor cell), so match the line the branch paints rather than one node.
    expect(document.body.textContent).toContain('> model-id-1, model-id-2');
    expect(screen.queryByText('Recommended models')).toBeNull();
    expect(screen.queryByText('Search')).toBeNull();
  });

  it('keeps the dialog open and shows the error when the plan fails', async () => {
    core.applyProviderInstallPlan.mockRejectedValueOnce(
      new Error('disk on fire'),
    );
    const { onClose, notify } = await runCustomProviderFlow();
    await press('return'); // save → rejects

    await vi.waitFor(() => {
      expect(screen.getByText(/Failed to authenticate/)).toBeTruthy();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(core.logAuth).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'error' }),
    );
  });

  it('takes the read again after a preset flow’s terminal submit fails', async () => {
    // Models is the last step of every preset flow, so its Enter only fires the
    // install and reports nothing about how it went. A rejected install leaves
    // this very step on screen, where the latch that Enter armed would swallow
    // every key — the user could neither correct the field nor retry, and Esc
    // out of the wizard was the only way left.
    core.applyProviderInstallPlan.mockRejectedValueOnce(new Error('401'));
    await runPresetFlowToTerminalModels();
    await press('return'); // fires the install → rejects

    await vi.waitFor(() => {
      expect(screen.getByText(/Failed to authenticate/)).toBeTruthy();
    });
    expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    await press('return');
    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(2);
    });
  });

  it('takes the read again after a submit that saved no conversation model', async () => {
    // The other path that keeps the dialog open on the step that submitted: the
    // install succeeded but saved only service models, so the wizard stays where
    // it was and the field has to take keys again just the same.
    const servicePlan = providerConfig.buildInstallPlan(minimaxProvider, {
      baseUrl: providerConfig.resolveBaseUrl(minimaxProvider),
      apiKey: 'test-image',
      modelIds: ['image-01'],
    });
    const build = vi
      .spyOn(providerConfig, 'buildInstallPlan')
      .mockReturnValue(servicePlan);
    try {
      await runPresetFlowToTerminalModels();
      await press('return');
      await vi.waitFor(() => {
        expect(
          screen.getByText(
            'Service models saved. Configure a conversation model to start chatting.',
          ),
        ).toBeTruthy();
      });
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
      await press('return');
      await vi.waitFor(() => {
        expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(2);
      });
    } finally {
      build.mockRestore();
    }
  });

  it('renders QwenCloud flow title in Chinese when locale is zh (T1)', async () => {
    await setLanguageAsync('zh');
    try {
      renderDialog();
      // The main-menu labels are what this conversion unfroze. `translations`
      // is empty at import time, so the pre-conversion module-scope
      // `MAIN_ITEMS` would still paint the English 'QwenCloud' here; the
      // render-time `getMainItems()` paints the zh entry. Asserting the menu
      // before pressing return is what makes this case discriminate — the
      // sub-menu title asserted below was already render-time at the base.
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain('千问AI平台');
      });
      expect(document.body.textContent).toContain(
        '官方推荐配置：Token Plan 或 Standard API Key',
      );
      await press('down');
      await press('return'); // main: QwenCloud → qwencloud-select
      expect(screen.getByText('千问AI平台 · 接入方式')).toBeTruthy();
      // The nav hint is the one converted symbol whose key is translated and
      // that no other suite can observe — this file is the only importer of the
      // real dialog — and the select branch above is what paints it
      // (`dialogs-auth.tsx:1730`). Freezing it back to a module-scope `t(...)`
      // keeps every other assertion in this file green, so this is the line
      // that has to go red if the render-time conversion is reverted.
      expect(document.body.textContent).toContain(
        'Enter 选择，↑↓ 导航，Esc 返回',
      );
      await press('return'); // Token Plan → provider-setup
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain('千问AI平台');
      });
      expect(document.body.textContent).not.toContain('QwenCloud · Step');
    } finally {
      await setLanguageAsync('en');
    }
  });

  it('shows Token Plan and Standard API Key in QwenCloud sub-menu but not Coding Plan (T3+T4)', async () => {
    renderDialog();
    await press('down');
    await press('return'); // main: QwenCloud → qwencloud-select
    expect(screen.getByText('Token Plan')).toBeTruthy();
    expect(screen.getByText('Standard API Key')).toBeTruthy();
    expect(screen.queryByText('Coding Plan')).toBeNull();
  });
});

describe('bracketed-paste into dialog inputs (#57)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.logAuth.mockReset();
  });

  /** Walk the wizard up to the API-key step (custom provider, default protocol). */
  async function runToApiKeyStep(): Promise<void> {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol
    await press('return'); // protocol: OpenAI-compatible → API selection
    await press('return'); // API: Chat Completions → baseUrl input
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey
  }

  /** Walk the wizard up to the base-URL input step. */
  async function runToBaseUrlInput(): Promise<void> {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol
    await press('return'); // protocol: OpenAI-compatible → API selection
    await press('return'); // API: Chat Completions → baseUrl input
  }

  /** The step titles the wizard walks through from the API key to the review. */
  async function runToReviewStep(): Promise<void> {
    await typeText('sk-test');
    await press('return'); // apiKey → models
    await typeText('test-model');
    await press('return'); // models → advancedConfig
    await press('return'); // advancedConfig → review
  }

  /**
   * A held key repeats out of one stdin read, and so does a bracketed paste's
   * trailing Enter: every keystroke and the Enter that commits them are handled
   * against the render that registered the handler.
   */
  async function typeBatchedThenEnter(text: string): Promise<void> {
    const handler = lastKeyboardHandler();
    await act(async () => {
      for (const char of text) {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
    });
  }

  it('keeps every character of a burst that shares one batch', async () => {
    await runToApiKeyStep();
    await typeBatched('sk-burst-key');
    expect(
      screen.getByText((_, element) => element?.textContent === 'sk-burst-key'),
    ).toBeTruthy();
    // the burst is what the wizard carries forward, not its last character
    await press('return'); // apiKey → models
    expect(
      screen.getByText(/Enter model IDs separated by commas/),
    ).toBeTruthy();
  });

  it('submits the burst that shares one batch with its Enter', async () => {
    await runToApiKeyStep();
    await typeBatchedThenEnter('sk-burst-key');
    // Before the fix the Enter read the flow's state, which no render had
    // refreshed yet, and the step refused the key it was showing; the submit now
    // reads the editor's live text, so the burst lands on the models step.
    expect(
      screen.getByText(/Enter model IDs separated by commas/),
    ).toBeTruthy();
  });

  it('carries the URL typed in the same batch as its Enter to the review', async () => {
    await runToBaseUrlInput();
    await typeBatchedThenEnter('https://x.test');
    // A stale empty URL fell back to the protocol default without an error, so
    // the wizard advanced and saved the endpoint nobody typed.
    expect(screen.getByText(/Step 4\/7 · API Key/)).toBeTruthy();
    await runToReviewStep();
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
    expect(document.body.textContent).toContain('"baseUrl": "https://x.test"');
    expect(document.body.textContent).not.toContain('api.openai.com');
  });

  it('ignores the keystrokes that trail the Enter of the same read', async () => {
    await runToApiKeyStep();
    const build = vi.spyOn(providerConfig, 'buildInstallPlan');
    try {
      const handler = lastKeyboardHandler();
      await act(async () => {
        for (const char of 'sk-test') {
          handler(baseKeyEvent({ name: char, sequence: char }));
        }
        handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
        // The read is not over: the Enter moved the wizard on, and this key is
        // still dispatched to the step that was on screen when it started.
        handler(baseKeyEvent({ name: 'Z', sequence: 'Z' }));
      });
      await typeText('test-model');
      await press('return'); // models → advancedConfig
      await press('return'); // advancedConfig → review
      await press('return'); // review → save
      // The review step builds the plan again for its preview, so the submit
      // count is the install call; the key it carried must be the burst alone.
      await vi.waitFor(() =>
        expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1),
      );
      const keys = build.mock.calls.map((call) => call[1]?.apiKey);
      expect(keys).toContain('sk-test');
      expect(keys).not.toContain('sk-testZ');
    } finally {
      build.mockRestore();
    }
  });

  it('ignores the keystroke that trails the models step Enter', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom input focused)
    const build = vi.spyOn(providerConfig, 'buildInstallPlan');
    try {
      const handler = lastKeyboardHandler();
      await act(async () => {
        for (const char of 'mod') {
          handler(baseKeyEvent({ name: char, sequence: char }));
        }
        handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
        handler(baseKeyEvent({ name: 'Z', sequence: 'Z' }));
      });
      await press('return'); // advancedConfig → review
      await press('return'); // review → save
      await vi.waitFor(() =>
        expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1),
      );
      const ids = build.mock.calls.map((call) =>
        JSON.stringify(call[1]?.modelIds),
      );
      expect(ids).toContain('["mod"]');
      expect(ids).not.toContain('["modZ"]');
    } finally {
      build.mockRestore();
    }
  });

  it('ignores the digit that trails the advanced-config step Enter', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models
    await typeText('test-model');
    await press('return'); // models → advancedConfig
    await press('down'); // thinking → modality
    await press('down'); // modality → context window
    const handler = lastKeyboardHandler();
    await act(async () => {
      for (const char of '12') {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      handler(baseKeyEvent({ name: '3', sequence: '3' }));
    });
    // The review step prints what will be saved, and the Enter that left the
    // advanced-config step carried 12. The trailing digit belongs to no step.
    expect(document.body.textContent).toContain('"contextWindowSize": 12');
    expect(document.body.textContent).not.toContain('"contextWindowSize": 123');
  });

  it('ignores the paste that trails the advanced-config step Enter', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models
    await typeText('test-model');
    await press('return'); // models → advancedConfig
    await press('down'); // thinking → modality
    await press('down'); // modality → context window
    const handler = lastKeyboardHandler();
    const pasteHandler = mocks.state.pasteHandlers.at(-1);
    if (!pasteHandler) throw new Error('no paste handler registered');
    await act(async () => {
      for (const char of '12') {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      // One stdin read dispatches its keys and its pastes in order to the same
      // still-registered handlers, with no commit in between, so a paste the
      // terminal buffered while the app was busy lands after the Enter.
      pasteHandler(makePasteEvent('3'));
    });
    expect(document.body.textContent).toContain('"contextWindowSize": 12');
    expect(document.body.textContent).not.toContain('"contextWindowSize": 123');
  });

  it('keeps taking the read after an Enter the step refused', async () => {
    await runToBaseUrlInput();
    const handler = lastKeyboardHandler();
    await act(async () => {
      for (const char of 'abc') {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      // A refused Enter keeps the step mounted, so the read is still this
      // field's: only an Enter that moved the wizard ends it.
      for (const char of 'def') {
        handler(baseKeyEvent({ name: char, sequence: char }));
      }
    });
    expect(
      screen.getByText((_, element) => element?.textContent === 'abcdef'),
    ).toBeTruthy();
    expect(
      screen.getByText(/Enter the API endpoint for this protocol/),
    ).toBeTruthy();
  });

  it('submits a paste that shares its read with the Enter', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models
    const pasteHandler = mocks.state.pasteHandlers.at(-1);
    if (!pasteHandler) throw new Error('no paste handler registered');
    const keyHandler = lastKeyboardHandler();
    await act(async () => {
      pasteHandler(makePasteEvent('pasted-model'));
      keyHandler(baseKeyEvent({ name: 'return', sequence: '\r' }));
    });
    await press('return'); // advancedConfig: skip → review
    expect(document.body.textContent).toContain('"id": "pasted-model"');
  });

  it('inserts a paste into the API-key input and prevents default', async () => {
    await runToApiKeyStep();
    const event = await pasteText('sk-pasted-key');
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(screen.getByText('sk-pasted-key')).toBeTruthy();
    // the pasted key is what the wizard carries forward, not a lost paste
    await press('return'); // apiKey → models
    expect(
      screen.getByText(/Enter model IDs separated by commas/),
    ).toBeTruthy();
  });

  it('keeps a pasted line break out of the field row', async () => {
    await runToApiKeyStep();
    // Line-ending normalization itself is pinned in line-edit's own tests; this
    // one covers what the wizard draws: only the line the caret sits on, so the
    // other line reaches the screen when the caret crosses the break.
    await pasteText('key-1\r\nkey-2');
    expect(document.body.textContent).toContain('key-2');
    expect(document.body.textContent).not.toContain('key-1');
    await press('a', { ctrl: true, sequence: '\x01' });
    await press('left');
    expect(document.body.textContent).toContain('key-1');
    expect(document.body.textContent).not.toContain('key-2');
  });

  it('appends a paste after typed text in the models custom-ID input', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom input focused)
    await typeText('typed-');
    const event = await pasteText('pasted-model');
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(
        (_, element) => element?.textContent === 'typed-pasted-model',
      ),
    ).toBeTruthy();
    await press('return'); // models → advancedConfig
    expect(
      screen.getByText(/Optional: configure advanced generation settings/),
    ).toBeTruthy();
  });

  it('ignores a paste while a toggle row owns the advanced-config focus', async () => {
    await runToApiKeyStep();
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom input focused)
    await pasteText('debug-model'); // fill the custom-ID input via paste
    await press('return'); // models → advancedConfig (focus on the first toggle)
    const event = await pasteText('12345');
    // guard bails before consuming: no preventDefault, ctx stays auto
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(screen.getByText('auto')).toBeTruthy();
    await press('return'); // advancedConfig: skip → review
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
  });
});

describe('caret editing in dialog text fields (#107)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.logAuth.mockReset();
  });

  /** Walk to the base-URL step, whose field starts empty. */
  async function runToBaseUrlStep(): Promise<void> {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol
    await press('return'); // protocol: OpenAI-compatible → API selection
    await press('return'); // API: Chat Completions → baseUrl input
  }

  /** Walk to the advanced-config step with the context-window row focused. */
  async function runToContextWindowRow(): Promise<void> {
    await runToBaseUrlStep();
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey
    await typeText('sk-test');
    await press('return'); // apiKey → models
    await typeText('test-model');
    await press('return'); // models → advancedConfig
    await press('down'); // thinking → modality
    await press('down'); // modality → context window (index 2 while it's closed)
  }

  /** Read only the FieldText component, excluding adjacent prompts and labels. */
  function focusedField(): { text: string; cell: string } {
    const cell = cursorCell();
    if (!cell) throw new Error('no field renders a cursor cell');
    const field = cell.closest('[data-field-text]');
    if (!field) throw new Error('cursor cell is outside FieldText');
    return {
      text: field.textContent ?? '',
      cell: cell.textContent ?? '',
    };
  }

  it.each(['URL', 'API key'])(
    'clears only the %s field and retains local undo without consuming global Ctrl+C',
    async (fieldName) => {
      await runToBaseUrlStep();
      if (fieldName === 'API key') {
        await typeText('https://api.example.com/v1');
        await press('return');
      }
      const empty = focusedField();
      await typeText('ab😀');
      await press('left');
      const previous = focusedField();
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      await press('c', {
        ctrl: true,
        sequence: '\x03',
        preventDefault,
        stopPropagation,
      });
      expect(focusedField()).toEqual(empty);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(stopPropagation).not.toHaveBeenCalled();
      await press('z', { ctrl: true, sequence: '\x1a' });
      expect(focusedField()).toEqual(previous);
      await press('c', { ctrl: true, shift: true, sequence: '\x03' });
      await press('d', { ctrl: true, sequence: '\x04' });
      expect(focusedField()).toEqual(previous);
    },
  );

  it('inserts at the position the arrows left the caret', async () => {
    await runToBaseUrlStep();
    await typeText('abcdef');
    await press('left');
    await press('left');
    await typeText('X');
    expect(focusedField()).toEqual({ text: 'abcdXef', cell: 'e' });
  });

  it('marks an empty field as a placeholder lane and a filled one as a value lane', async () => {
    await runToBaseUrlStep();
    const lane = () =>
      document
        .querySelector('[data-screen-reader-id^="screen-reader-input-line"]')
        ?.getAttribute('data-screen-reader-id');
    expect(lane()).toBe('screen-reader-input-line-placeholder');
    await typeText('https://api.example.com/v1');
    expect(lane()).toBe('screen-reader-input-line');
  });

  it('marks the empty context-window row as a placeholder lane', async () => {
    await runToContextWindowRow();
    const lane = () =>
      document
        .querySelector('[data-screen-reader-id^="screen-reader-input-line"]')
        ?.getAttribute('data-screen-reader-id');
    expect(lane()).toBe('screen-reader-input-line-placeholder');
    await typeText('4096');
    expect(lane()).toBe('screen-reader-input-line');
  });

  it('draws the model step’s custom-ID field with its own caret', async () => {
    await runToBaseUrlStep();
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey
    await typeText('sk-test');
    await press('return'); // apiKey → models, custom-ID input focused
    await typeText('ab');
    await press('left');
    await typeText('X');
    expect(focusedField()).toEqual({ text: 'aXb', cell: 'b' });
  });

  it('keeps the caret at either end for ctrl+A and ctrl+E', async () => {
    await runToBaseUrlStep();
    await typeText('ab');
    await press('a', { ctrl: true, sequence: '\x01' });
    expect(focusedField()).toEqual({ text: 'ab', cell: 'a' });
    await press('e', { ctrl: true, sequence: '\x05' });
    // past the last code point ink draws a blank cell, which the text keeps
    expect(focusedField()).toEqual({ text: 'ab ', cell: ' ' });
    await typeText('c');
    expect(focusedField()).toEqual({ text: 'abc ', cell: ' ' });
  });

  it('erases backward with backspace and forward with delete', async () => {
    await runToBaseUrlStep();
    await typeText('abcd');
    await press('a', { ctrl: true, sequence: '\x01' });
    await press('backspace');
    // nothing left of the caret, so the value stands
    expect(focusedField()).toEqual({ text: 'abcd', cell: 'a' });
    await press('delete');
    expect(focusedField()).toEqual({ text: 'bcd', cell: 'b' });
  });

  it('erases the word left of the caret with ctrl+W', async () => {
    await runToBaseUrlStep();
    await typeText('https://openai');
    await press('w', { ctrl: true, sequence: '\x17' });
    expect(focusedField()).toEqual({ text: 'https:// ', cell: ' ' });
    // the edited value, not the typed one, is what the step submits
    await press('return');
    expect(screen.getByText(/Step 4\/7 · API Key/)).toBeTruthy();
  });

  it('sends ctrl+E to the end of a pasted value and bare End to its own line', async () => {
    await runToBaseUrlStep();
    await pasteText('https://one.test\nhttps://two.test');
    // The paste leaves the caret at the value's end, and ctrl+A is ink's line
    // home, so the row drawn is the second line and the caret opens it.
    await press('a', { ctrl: true, sequence: '\x01' });
    expect(focusedField()).toEqual({ text: 'https://two.test', cell: 'h' });
    // Walk back over the break: the offset just past it belongs to the first
    // line's end, so two lefts park the caret inside that line.
    await press('left');
    await press('left');
    expect(focusedField()).toEqual({ text: 'https://one.test', cell: 't' });
    await press('e', { ctrl: true, sequence: '\x05' });
    await typeText('s');
    // ink's ctrl+E binding is the end of the value, not of the caret's line, so
    // from the first line it crosses the break: the row switches and the
    // character lands on the second line rather than before the break.
    expect(focusedField()).toEqual({ text: 'https://two.tests ', cell: ' ' });
    // The bare key is ink's reducer move, which stops at the line the caret is
    // on. Park the caret inside the first line — ctrl+A after the ctrl+E jump
    // lands on the second line's start — and End takes it to that line's end,
    // so the next character lands before the break rather than at the value's.
    await press('a', { ctrl: true, sequence: '\x01' });
    await press('left');
    await press('left');
    await press('end');
    await typeText('X');
    // The row holds the caret's line and nothing else, so a caret parked on the
    // break shows a blank cell where ink's own row would.
    expect(focusedField()).toEqual({ text: 'https://one.testX ', cell: ' ' });
    // Crossing the break proves the value kept it: the row switches lines, and
    // the second line was never on screen until the caret reached it.
    await press('right');
    expect(focusedField()).toEqual({
      text: 'https://two.tests',
      cell: 'h',
    });
  });

  it('keeps numeric history and sends only accepted digits to the real owner', async () => {
    const observed: string[] = [];
    const useOriginal = providerSetupFlow.useProviderSetupFlow;
    const useObservedProviderSetupFlow = (
      ...args: Parameters<typeof useOriginal>
    ) => {
      const flow = useOriginal(...args);
      return {
        ...flow,
        changeContextWindowSize(value: string) {
          observed.push(value);
          flow.changeContextWindowSize(value);
        },
      };
    };
    const spy = vi
      .spyOn(providerSetupFlow, 'useProviderSetupFlow')
      .mockImplementation(useObservedProviderSetupFlow);
    try {
      await runToContextWindowRow();
      await typeText('123');
      await typeText('x');
      await press('z', { ctrl: true, sequence: '\x1a' });
      expect(focusedField().text.trimEnd()).toBe('12');
      await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
      expect(focusedField().text.trimEnd()).toBe('123');
      await pasteText('1,024');
      expect(focusedField().text.trimEnd()).toBe('1231024');
      expect(observed).toContain('123');
      expect(observed).toContain('1231024');
      expect(observed.every((value) => /^[0-9]*$/.test(value))).toBe(true);
      await press('z', { ctrl: true, sequence: '\x1a' });
      expect(focusedField().text.trimEnd()).toBe('123');
      await press('z', { ctrl: true, sequence: '\x1a' });
      expect(focusedField().text.trimEnd()).toBe('12');
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps older accepted edits across a normalized numeric paste', async () => {
    await runToContextWindowRow();
    await typeText('12');
    await pasteText('1,024');
    expect(focusedField().text.trimEnd()).toBe('121024');
    await press('z', { ctrl: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('12');
    await press('z', { ctrl: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('1');
    await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
    await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('121024');
    await press('return');
    expect(document.body.textContent).toContain('"contextWindowSize": 121024');
  });

  it('handles an invalid numeric key between edit and history in one read', async () => {
    await runToContextWindowRow();
    await typeText('12');
    const handler = lastKeyboardHandler();
    await act(async () => {
      handler(baseKeyEvent({ name: '3', sequence: '3' }));
      handler(baseKeyEvent({ name: 'x', sequence: 'x' }));
      handler(baseKeyEvent({ name: 'z', ctrl: true, sequence: '\x1a' }));
      handler(
        baseKeyEvent({ name: 'z', ctrl: true, shift: true, sequence: '\x1a' }),
      );
      handler(baseKeyEvent({ name: 'z', ctrl: true, sequence: '\x1a' }));
    });
    expect(focusedField().text.trimEnd()).toBe('12');
    await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('123');
    await press('return');
    expect(document.body.textContent).toContain('"contextWindowSize": 123');
  });

  it('keeps redo when a numeric paste contains no valid characters', async () => {
    await runToContextWindowRow();
    await typeText('12');
    await press('z', { ctrl: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('1');
    const event = await pasteText('invalid,');
    expect(event.preventDefault).toHaveBeenCalled();
    await press('z', { ctrl: true, shift: true, sequence: '\x1a' });
    expect(focusedField().text.trimEnd()).toBe('12');
  });

  it('accepts a numeric clear through the real flow and Undo submits its prior number', async () => {
    const observed: string[] = [];
    const useOriginal = providerSetupFlow.useProviderSetupFlow;
    const useObservedProviderSetupFlow = (
      ...args: Parameters<typeof useOriginal>
    ) => {
      const flow = useOriginal(...args);
      return {
        ...flow,
        changeContextWindowSize(value: string) {
          observed.push(value);
          flow.changeContextWindowSize(value);
        },
      };
    };
    const spy = vi
      .spyOn(providerSetupFlow, 'useProviderSetupFlow')
      .mockImplementation(useObservedProviderSetupFlow);
    try {
      await runToContextWindowRow();
      await typeText('12');
      await press('c', { ctrl: true, sequence: '\x03' });
      expect(observed.at(-1)).toBe('');
      expect(contextRow()).toMatch(/Context window: auto$/);
      const handler = lastKeyboardHandler();
      await act(async () => {
        handler(baseKeyEvent({ name: 'z', ctrl: true, sequence: '\x1a' }));
        handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      });
      expect(document.body.textContent).toContain('"contextWindowSize": 12');
      expect(observed.every((value) => /^[0-9]*$/.test(value))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the context window when a same-read arrow left the row before Ctrl+C', async () => {
    await runToContextWindowRow();
    await typeText('128000');
    // Focus wraps, so the ↓ of this read leaves the context-window row and the
    // Ctrl+C behind it belongs to the toggle row it landed on. Read from the
    // render that armed the handler, the clear still sees the old row and
    // silently turns the stored number into auto.
    const handler = lastKeyboardHandler();
    await act(async () => {
      handler(baseKeyEvent({ name: 'down', sequence: 'down' }));
      handler(baseKeyEvent({ name: 'c', ctrl: true, sequence: '\x03' }));
    });
    await press('up'); // back onto the context-window row
    expect(focusedField().text.trimEnd()).toBe('128000');
    expect(contextRow()).toMatch(/Context window: 128000\s*$/);
  });

  it('does not spend Undo on a numeric Space in the same read before submit', async () => {
    const observed: string[] = [];
    const useOriginal = providerSetupFlow.useProviderSetupFlow;
    const useObservedProviderSetupFlow = (
      ...args: Parameters<typeof useOriginal>
    ) => {
      const flow = useOriginal(...args);
      return {
        ...flow,
        changeContextWindowSize(value: string) {
          observed.push(value);
          flow.changeContextWindowSize(value);
        },
      };
    };
    const spy = vi
      .spyOn(providerSetupFlow, 'useProviderSetupFlow')
      .mockImplementation(useObservedProviderSetupFlow);
    try {
      await runToContextWindowRow();
      await typeText('12');
      const handler = lastKeyboardHandler();
      await act(async () => {
        handler(baseKeyEvent({ name: '3', sequence: '3' }));
        handler(baseKeyEvent({ name: 'space', sequence: ' ' }));
        handler(baseKeyEvent({ name: 'z', ctrl: true, sequence: '\x1a' }));
        handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
      });
      expect(document.body.textContent).toContain('"contextWindowSize": 12');
      expect(document.body.textContent).not.toContain(
        '"contextWindowSize": 123',
      );
      expect(observed).toContain('123');
      expect(observed.every((value) => /^[0-9]*$/.test(value))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('edits the context-window field in place', async () => {
    await runToContextWindowRow();
    await typeText('1234');
    await press('left');
    await press('left');
    await typeText('9');
    expect(focusedField()).toEqual({ text: '12934', cell: '3' });
    // The step's setter keeps digits only, so a letter never reaches the value —
    // and never moves the caret either, so the next digit lands where this one
    // was parked. ink stores the rejected letter in its own buffer instead,
    // which is recorded as a divergence rather than ported.
    await typeText('x');
    expect(focusedField()).toEqual({ text: '12934', cell: '3' });
    await typeText('7');
    expect(focusedField()).toEqual({ text: '129734', cell: '3' });
    await press('return');
    expect(screen.getByText(/Step 7\/7 · Review/)).toBeTruthy();
    expect(document.body.textContent).toContain('"contextWindowSize": 129734');
  });

  /** The text the row owning the context-window field renders. */
  function contextRow(): string {
    const rows = [...document.querySelectorAll('div')].filter((el) =>
      (el.textContent ?? '').includes('Context window'),
    );
    const last = rows[rows.length - 1];
    if (!last) throw new Error('no context-window row rendered');
    return last.textContent ?? '';
  }

  it('prints the whole value of a field that lost the cursor', async () => {
    await runToContextWindowRow();
    await typeText('1234');
    await press('left');
    expect(focusedField()).toEqual({ text: '1234', cell: '4' });
    // ↑ hands the cursor to the toggle row above, as ink's does, and the field
    // keeps printing every character: the highlight marks which row the caret is
    // in, it is not part of the value.
    await press('up');
    expect(contextRow()).toMatch(/Context window: 1234$/);
    await press('down');
    expect(focusedField()).toEqual({ text: '1234', cell: '4' });
  });

  it('keeps the caret a late install verdict finds parked in an earlier field', async () => {
    // The install is async, so its verdict can land after the user has Esc'd back
    // to a field that never submitted. Re-arming the latch there re-seeds that
    // field from its value and throws the parked caret away, so the next
    // Backspace deletes a character the user did not mean to.
    let rejectInstall: (error: Error) => void = () => {};
    core.applyProviderInstallPlan.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectInstall = reject;
        }),
    );
    await runPresetFlowToTerminalModels();
    await press('return'); // models: fires the install, which stays in flight
    await pressEsc(); // back to the API-key step
    await press('left');
    await press('left');
    expect(focusedField()).toEqual({ text: 'sk-test', cell: 's' });
    await act(async () => {
      rejectInstall(new Error('401'));
    });
    await vi.waitFor(() => {
      expect(screen.getByText(/Failed to authenticate/)).toBeTruthy();
    });
    expect(focusedField()).toEqual({ text: 'sk-test', cell: 's' });
    await press('backspace');
    expect(focusedField()).toEqual({ text: 'sk-tst', cell: 's' });
  });

  it('draws no bidi override out of a field a paste put one in', async () => {
    // stripUnsafeCharacters keeps U+202E, so a bracketed paste can park a
    // RIGHT-TO-LEFT OVERRIDE in a field's value. The value holds every code
    // point; the cell the caret sits on must not emit one raw and rewrite the
    // direction of the row the user is reading.
    await runToBaseUrlStep();
    await pasteText('ab\u202ecd');
    await press('left');
    await press('left');
    await press('left');
    expect(focusedField()).toEqual({ text: 'ab cd', cell: ' ' });
    expect(document.body.textContent).not.toContain('\u202e');
  });
});

describe('recommended-model checkboxes out of one read (#113)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.logAuth.mockReset();
  });

  const SPACE = { name: 'space', sequence: ' ' };
  const ENTER = { name: 'return', sequence: '\r' };
  const DOWN = { name: 'down', sequence: '\x1b[B' };

  /** Every key of one stdin read, dispatched without a render in between. */
  async function pressBatched(
    keys: Array<Record<string, unknown>>,
  ): Promise<void> {
    const handler = lastKeyboardHandler();
    await act(async () => {
      for (const key of keys) handler(baseKeyEvent(key));
    });
  }

  /**
   * Walk the DeepSeek wizard to the model-IDs step, where the custom-ID input
   * holds focus. A custom provider ships no recommended list, so a preset is
   * the only route to the checkboxes.
   */
  async function runToModelsStep(availableTerminalHeight?: number) {
    const dialog = renderDialog({ availableTerminalHeight });
    await press('down');
    await press('down');
    await press('down'); // main: THIRD_PARTY_PROVIDERS
    await press('return'); // → thirdparty-select, DeepSeek on top
    await press('return'); // DeepSeek → apiKey
    await typeText('sk-test');
    await press('return'); // apiKey → models (custom-ID input focused)
    return dialog;
  }

  it('clips a model label to the one physical row its charge pays', async () => {
    // The list charges each row a single physical row, so the label owns the
    // content width less the radio box's four columns and must clip: an
    // unclipped 51-column label wraps at a 38-column terminal and paints a
    // second row the unshrinkable frame cannot shed.
    mocks.state.width = 38;
    try {
      const dialog = await runToModelsStep();
      dialog.rerenderAt(29);
      expect(screen.getByText(/^deepseek-v4-pro/).textContent).toHaveLength(26);
    } finally {
      mocks.state.width = 100;
    }
  });

  it('refuses the recommended rows a short region cannot paint', async () => {
    // At region 21 the step's measured chrome pays for exactly one model row,
    // so `deepseek-flash` sits below the clip. A held ↓ walks `focus` on
    // to it and Space would toggle a model the user never saw — which the
    // Enter of the same read then writes into the install plan.
    const dialog = await runToModelsStep();
    dialog.rerenderAt(21);
    await press('tab'); // custom-ID input → search field
    await press('tab'); // search field → the one painted row
    expect(screen.getByText(/^deepseek-v4-pro(\s|$)/)).not.toBeNull();
    expect(screen.queryByText(/^deepseek-flash(\s|$)/)).toBeNull();

    const build = vi.spyOn(providerConfig, 'buildInstallPlan');
    try {
      await pressBatched([DOWN, SPACE, ENTER]);
      await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
      // Only the painted row's tick was undone. Without the window the ↓
      // reaches `deepseek-flash` below the clip and the Space unticks it,
      // so the plan ships `deepseek-v4-pro` alone.
      expect(build.mock.calls[0]?.[1]?.modelIds).toEqual(['deepseek-flash']);
    } finally {
      build.mockRestore();
    }
  });

  async function runToRecommendedList(): Promise<void> {
    await runToModelsStep();
    await press('tab'); // → search field
    await press('tab'); // → recommended list, first row
  }

  // Rows carry ink's formatted label (the id padded out to the description
  // column), so the id only ever matches as a prefix; the radio lives in a
  // sibling box one level up from the label.
  function recommendedRow(id: string): string {
    const label = screen.getByText(new RegExp(`^${id}(\\s|$)`));
    const row = label.parentElement?.parentElement;
    if (!row) throw new Error(`the ${id} row is not mounted`);
    return row.textContent ?? '';
  }

  it('applies every tick of a held Space to the same checkbox', async () => {
    await runToRecommendedList();
    // DeepSeek pre-checks both of its models, so the step opens filled.
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.RADIO_FILLED);
    await pressBatched([SPACE, SPACE]);
    // Two ticks out of one read cancel each other. Held from the render that
    // armed the handler, the second one re-toggles what the first one changed.
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.RADIO_FILLED);
    await pressBatched([SPACE]);
    // ...and one tick still clears the row, so the batch above is not a no-op.
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.CIRCLE_EMPTY);
  });

  it('submits the tick made in the same read as Enter', async () => {
    await runToRecommendedList();
    const build = vi.spyOn(providerConfig, 'buildInstallPlan');
    try {
      await pressBatched([SPACE, ENTER]);
      await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
      expect(build.mock.calls[0]?.[1]?.modelIds).toEqual(['deepseek-flash']);
    } finally {
      build.mockRestore();
    }
  });

  it('lands the Space on the row the arrows of the same read reached', async () => {
    await runToModelsStep();
    // Custom-ID field → search field → first row, all out of one read. Read
    // from the render that armed the handler, the Space would still see the
    // custom-ID field and type a space into it instead of toggling a row.
    await pressBatched([DOWN, DOWN, SPACE]);
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.CIRCLE_EMPTY);
  });

  it('toggles the row an arrow of the same read moved to', async () => {
    await runToRecommendedList();
    await pressBatched([DOWN, SPACE]);
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.RADIO_FILLED);
    expect(recommendedRow('deepseek-flash')).toContain(ICON.CIRCLE_EMPTY);
  });

  it('filters the recommended list from the search field one Tab away', async () => {
    await runToModelsStep();
    await press('tab'); // custom-ID input → search field
    await typeText('flash');
    expect(screen.queryByText(/^deepseek-v4-pro(\s|$)/)).toBeNull();
    expect(recommendedRow('deepseek-flash')).toContain(ICON.RADIO_FILLED);
  });

  it('clears the search query on Ctrl+C and paints the whole list again', async () => {
    await runToModelsStep();
    await press('tab'); // custom-ID input → search field
    await typeText('flash');
    expect(screen.queryByText(/^deepseek-v4-pro(\s|$)/)).toBeNull();
    await press('c', { ctrl: true, sequence: '\x03' });
    // The empty active field paints its placeholder under the caret cell.
    expect(
      screen.getByText((_, element) => element?.textContent === '> search'),
    ).toBeTruthy();
    expect(recommendedRow('deepseek-v4-pro')).toContain(ICON.RADIO_FILLED);
    expect(recommendedRow('deepseek-flash')).toContain(ICON.RADIO_FILLED);
  });

  it('marks the real ASCII caret and Models custom/search focus without changing field values', async () => {
    await runToModelsStep();
    await typeText('abc');
    await press('left');
    const fields = () => [...document.querySelectorAll('[data-field-text]')];
    expect(
      fields()[0].querySelector(
        '[data-screen-reader-id="screen-reader-caret-active-2"]',
      ),
    ).not.toBeNull();
    expect(
      fields()[1].querySelector(
        '[data-screen-reader-id="screen-reader-caret-inactive-0"]',
      ),
    ).not.toBeNull();
    await press('tab');
    expect(
      fields()[0].querySelector(
        '[data-screen-reader-id="screen-reader-caret-inactive-2"]',
      ),
    ).not.toBeNull();
    expect(
      fields()[1].querySelector(
        '[data-screen-reader-id="screen-reader-caret-active-0"]',
      ),
    ).not.toBeNull();
    expect(fields()[0].textContent).toBe('abc');
  });

  it('marks the actual advanced toggle focus and boolean state', async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: Custom Provider → protocol
    await press('return'); // protocol → API selection
    await press('return'); // API → base URL
    await typeText('https://api.example.com/v1');
    await press('return'); // base URL → API key
    await typeText('sk-test');
    await press('return'); // API key → models
    await typeText('test-model');
    await press('return'); // models → advanced config
    expect(
      screen.getByText(/Optional: configure advanced generation settings/),
    ).toBeTruthy();
    const focused = () =>
      document.querySelector(
        '[data-screen-reader-id^="screen-reader-auth-toggle-focused-"]',
      )!;
    expect(focused().textContent).toContain('Enable thinking');
    const before = focused().getAttribute('data-screen-reader-id');
    await press('space');
    expect(focused().getAttribute('data-screen-reader-id')).not.toBe(before);
    expect(focused().textContent).toContain('Enable thinking');
    await press('down');
    expect(focused().textContent).toContain('Enable modality');
  });

  it('clears the custom-model-ID field on Ctrl+C before the step submits', async () => {
    await runToModelsStep();
    await typeText('my-model');
    expect(document.body.textContent).toContain('my-model');
    await press('c', { ctrl: true, sequence: '\x03' });
    expect(document.body.textContent).not.toContain('my-model');
    // The field stays editable: the clear is an edit, not a submit.
    await typeText('next-model');
    expect(document.body.textContent).toContain('next-model');
  });
});

describe('the wizard frame keeps its natural height', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
  });

  it('stays unshrinkable for the list-carrying wizard while the static summary sheds rows', () => {
    // The wizard's radio lists window from the region budget, so the frame
    // fits the region by construction and never needs to shed rows (F5-1:
    // the shrink opt-in is the static bodies'). The static no-config summary
    // keeps `shrinkable` so a short region sheds its blank rows the way ink
    // does.
    const wizard = render(
      <OpenTuiAuthDialog
        config={createMockConfig()}
        settings={createMockSettings()}
        onClose={() => {}}
        notify={() => {}}
      />,
    );
    expect(
      wizard.container.firstElementChild?.getAttribute('data-flex-shrink'),
    ).toBe('0');
    wizard.unmount();

    const summary = render(
      <OpenTuiAuthDialog
        settings={createMockSettings()}
        onClose={() => {}}
        notify={() => {}}
      />,
    );
    expect(
      summary.container.firstElementChild?.getAttribute('data-flex-shrink'),
    ).toBe('1');
  });

  it('windows the provider sub-menu from the region, so Enter only opens a painted provider', async () => {
    // Region 13: the main view's chrome (shell 6, the clipped rule and the
    // terms runs 5) leaves two rows, so one main row paints and the window
    // follows the cursor; the sub-menu's chrome (shell 6, hint 2) leaves
    // five rows, so two of the nine providers paint. Without the window all
    // nine paint into a region that clips them, and Enter commits whichever
    // row the cursor names.
    renderDialog({ availableTerminalHeight: 13 });
    await press('down');
    await press('down');
    await press('down'); // main: THIRD_PARTY_PROVIDERS
    await press('return'); // → thirdparty-select
    expect(screen.getByText('DeepSeek API Key')).toBeTruthy();
    expect(screen.getByText('Grok (xAI) API Key')).toBeTruthy();
    expect(screen.queryByText('MiniMax API Key')).toBeNull();

    // The window follows the cursor: two downs put MiniMax's row on and
    // DeepSeek's off, and Enter commits the painted MiniMax row.
    await press('down');
    await press('down');
    expect(screen.getByText('MiniMax API Key')).toBeTruthy();
    expect(screen.queryByText('DeepSeek API Key')).toBeNull();
    await press('return');
    expect(screen.getByText(/MiniMax API Key · Step 1\//)).toBeTruthy();
  });

  it('sheds the rule and terms block before the main list loses its last row', async () => {
    // The main chrome is eleven rows at this width. A thirteen-row region
    // pays it and paints one item with the terms block; a twelve-row one
    // leaves the full chrome a one-row budget and floor((1 + 1) / 3) = 0
    // items — the first-run wizard would refuse every key while Esc, armed
    // with the must-connect error, refuses to close. The rule and the terms
    // block shed instead: six chrome rows leave the list two items, and the
    // wizard stays usable.
    const { rerenderAt } = renderDialog({ availableTerminalHeight: 13 });
    expect(screen.getByText(/Terms of Services/)).toBeTruthy();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();

    rerenderAt(12);
    expect(screen.queryByText(/Terms of Services/)).toBeNull();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();
    expect(screen.getByText('QwenCloud')).toBeTruthy();

    await press('down');
    await press('down');
    await press('down'); // main: THIRD_PARTY_PROVIDERS — a painted row
    await press('return');
    expect(screen.getByText('Third-party Providers · Provider')).toBeTruthy();
  });

  it('sheds the main list margin row before the list loses its last row', async () => {
    // With the rule and terms block shed, the shell's six chrome rows leave
    // a seven-row region a one-row budget — less than an item's three-row
    // stride — so the list's own margin row sheds too and one provider row
    // paints: the frame is exactly the region's seven rows, and Enter opens
    // the painted row.
    const { onClose } = renderDialog({ availableTerminalHeight: 7 });
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();
    expect(screen.queryByText('QwenCloud')).toBeNull();

    await press('return');
    expect(screen.getByText('Waiting for sign-in…')).toBeTruthy();

    await pressEsc(); // a sub-view's Esc is goBack, unchanged
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refuses the main-menu keys when even the shed chrome pays zero rows, and Esc closes the dead view', async () => {
    // With the rule, the terms block and the list's margin row shed, the
    // main chrome is five rows, so a six-row region leaves a one-row budget
    // — less than an item's three-row stride. No row paints, and the arrows
    // and Enter must not address one: the view does not move. Esc must still
    // leave: arming the must-connect error over a list that cannot paint
    // would wedge the dialog shut, since the armed error then swallows every
    // later Esc.
    const { onClose } = renderDialog({ availableTerminalHeight: 6 });
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.queryByText('QwenCloud')).toBeNull();
    expect(screen.queryByText('Alibaba ModelStudio')).toBeNull();
    expect(screen.queryByText('Third-party Providers')).toBeNull();

    await press('down');
    await press('return');

    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.queryByText('Third-party Providers · Provider')).toBeNull();

    const consumed = await pressEsc();
    expect(consumed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('charges the Shell title the rows it wraps into at a narrow width', async () => {
    // At a 38-column terminal the 32-column sub-menu title wraps to two
    // rows, so the measured shell chrome is seven, not the flat six: a
    // fourteen-row region pays one provider row (a row's stride is three),
    // where the flat count paid two — and the unshrinkable frame grew a row
    // past the region.
    mocks.state.width = 38;
    renderDialog({ availableTerminalHeight: 14 });
    await press('down');
    await press('down');
    await press('down'); // main: THIRD_PARTY_PROVIDERS
    await press('return'); // → thirdparty-select
    expect(screen.getByText('Third-party Providers · Provider')).toBeTruthy();
    expect(screen.getByText('DeepSeek API Key')).toBeTruthy();
    expect(screen.queryByText('Grok (xAI) API Key')).toBeNull();
  });

  it('refuses the sub-menu keys when the region pays zero provider rows', async () => {
    // Navigated at region 13 and then shrunk past the sub-menu's chrome:
    // region 9 leaves one row — less than a provider row's three — so
    // nothing paints, and the arrows and Enter address nothing.
    const { rerenderAt } = renderDialog({ availableTerminalHeight: 13 });
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // → thirdparty-select
    expect(screen.getByText('DeepSeek API Key')).toBeTruthy();

    rerenderAt(9);
    expect(screen.queryByText('DeepSeek API Key')).toBeNull();
    await press('down');
    await press('return');
    // Still on the sub-menu: no provider setup opened.
    expect(screen.getByText('Third-party Providers · Provider')).toBeTruthy();
    expect(screen.queryByText(/Step 1\//)).toBeNull();
  });
});

describe('wire-API step cursor out of one read (#207)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    core.applyProviderInstallPlan.mockReset().mockResolvedValue(undefined);
    core.logAuth.mockReset();
  });

  it('saves the wire API the arrow of the same read moved to', async () => {
    renderDialog();
    await press('down');
    await press('down');
    await press('down');
    await press('down');
    await press('return'); // main: CUSTOM_PROVIDER → protocol
    await press('return'); // protocol: OpenAI-compatible → API selection
    // ↓ and Enter out of one stdin read. Read from the render that armed the
    // handler, the Enter still saw Chat Completions and saved the wrong wire.
    const handler = lastKeyboardHandler();
    await act(async () => {
      handler(baseKeyEvent({ name: 'down', sequence: '\x1b[B' }));
      handler(baseKeyEvent({ name: 'return', sequence: '\r' }));
    });
    await typeText('https://api.example.com/v1');
    await press('return'); // baseUrl → apiKey
    await typeText('sk-test');
    await press('return'); // apiKey → models
    await typeText('responses-model');
    await press('return'); // models → advancedConfig
    await press('return'); // advancedConfig → review
    await press('return'); // save
    await vi.waitFor(() => {
      expect(core.applyProviderInstallPlan).toHaveBeenCalledTimes(1);
    });
    expect(core.applyProviderInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ authType: AuthType.USE_OPENAI_RESPONSES }),
      expect.anything(),
    );
  });
});

describe('real subscription entry', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    mocks.state.width = 100;
    vi.clearAllMocks();
    vi.stubEnv('DEV', false);
    delete process.env['DEV'];
    vi.stubEnv('QWEN_OAUTH_BASE_URL', 'https://auth.qwen.ai');
    subscription.state = { status: 'waiting' };
    subscription.canCheckAgain = false;
    subscription.checking = false;
    subscription.connecting = false;
    subscription.connectionError = undefined;
    subscription.modelSelectionRequired = false;
  });
  afterEach(() => vi.unstubAllEnvs());

  it('opens the real view from the menu and exposes the real URL', async () => {
    const { config } = renderDialog();
    await press('return');
    expect(screen.getByText('Waiting for sign-in…')).toBeTruthy();
    expect(document.body.textContent).toContain(
      'user_code=REAL-CODE&client=cli',
    );
    expect(document.body.textContent).not.toContain('Local Mock');
    expect(config.refreshAuth).not.toHaveBeenCalled();
    await pressEsc();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
  });

  it('animates the waiting indicator and stops it when the panel closes', async () => {
    vi.useFakeTimers();
    renderDialog();
    try {
      await press('return');
      const waiting = screen.getByText('Waiting for sign-in…');
      expect(waiting.textContent).toContain(SPINNER_FRAMES[0]);
      expect(
        screen
          .getByText("If the browser didn't open, visit:")
          .getAttribute('data-fg'),
      ).toBe(C.dim);
      expect(
        screen
          .getByText('c to copy link · Esc to cancel')
          .getAttribute('data-fg'),
      ).toBe(C.dim);
      act(() => vi.advanceTimersByTime(SPINNER_INTERVAL_MS));
      expect(waiting.textContent).toContain(SPINNER_FRAMES[1]);
      await pressEsc();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('keeps the screen-reader waiting row byte-identical across spinner ticks', async () => {
    vi.useFakeTimers();
    const config = createMockConfig();
    config.getScreenReader = () => true;
    render(
      <OpenTuiAuthDialog
        config={config}
        settings={createMockSettings()}
        onClose={vi.fn()}
      />,
    );
    try {
      await press('return');
      const waiting = document.querySelector(
        '[data-screen-reader-id="screen-reader-live-auth-waiting"]',
      );
      expect(waiting?.textContent).toBe('Waiting for sign-in\u2026');
      const first = waiting!.textContent;
      for (let tick = 0; tick < 3; tick++) {
        act(() => vi.advanceTimersByTime(SPINNER_INTERVAL_MS));
        expect(waiting!.textContent).toBe(first);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('opens plans and switches to the complete provider menu without signing out', async () => {
    subscription.state = { status: 'purchase-required', plan: 'Free' };
    renderDialog();
    await press('return');
    expect(document.body.textContent).toContain('real@example.com');
    expect(screen.queryByText('Retry Connection')).toBeNull();
    expect(screen.queryByText('Sign out')).toBeNull();
    await press('return');
    expect(subscription.openPlans).toHaveBeenCalledTimes(1);
    await press('down');
    await press('return');
    expect(subscription.cancel).toHaveBeenCalledOnce();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.getByText('QwenCloud')).toBeTruthy();
    expect(screen.getByText('Alibaba ModelStudio')).toBeTruthy();
    expect(screen.getByText('Third-party Providers')).toBeTruthy();
    expect(screen.getByText('Custom Provider')).toBeTruthy();
  });

  it('replaces plans with Retry Connection after the automatic wait', async () => {
    subscription.state = { status: 'purchase-required', plan: 'Free' };
    subscription.canCheckAgain = true;
    renderDialog();
    await press('return');
    expect(screen.queryByText('View Plans')).toBeNull();
    expect(screen.queryByText('Switch Provider')).toBeNull();
    expect(screen.queryByText('Sign out')).toBeNull();
    expect(screen.getByText('Retry Connection')).toBeTruthy();
    await press('return');
    expect(subscription.checkAgain).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'switches accounts without leaving the subscription view (canCheckAgain=%s)',
    async (canCheckAgain) => {
      subscription.state = { status: 'purchase-required', plan: 'Free' };
      subscription.canCheckAgain = canCheckAgain;
      renderDialog();
      await press('return');
      for (let index = 0; index < (canCheckAgain ? 1 : 2); index++)
        await press('down');
      expect(screen.getByText('Use another account')).toBeTruthy();
      await press('return');
      expect(subscription.switchAccount).toHaveBeenCalledOnce();
      expect(subscription.cancel).not.toHaveBeenCalled();
      expect(screen.queryByText('Connect a Provider')).toBeNull();
    },
  );

  it('shows the development entry before configuring OAuth', () => {
    delete process.env['QWEN_OAUTH_BASE_URL'];
    renderDialog();
    expect(screen.getByText('Qwen Account with Subscription')).toBeTruthy();
  });

  it('waits for activation without a second Connect step', async () => {
    subscription.state = { status: 'ready', plan: 'Pro' };
    renderDialog();
    await press('return');
    expect(document.body.textContent).toContain(
      'Loading models from provider…',
    );
    expect(screen.queryByText('Connect')).toBeNull();
    expect(screen.queryByText('Sign out')).toBeNull();
  });

  it('returns to input for /model instead of offering inline model choices', async () => {
    subscription.state = { status: 'ready', plan: 'Pro' };
    subscription.connectionError =
      'The selected model, removed, is no longer available. Run /model to choose another model.';
    subscription.modelSelectionRequired = true;
    const { onClose } = renderDialog();
    await press('return');
    expect(document.body.textContent).toContain('Run /model');
    expect(screen.queryByText('Retry')).toBeNull();
    await pressEsc();
    expect(onClose).toHaveBeenCalledOnce();
    expect(subscription.connect).not.toHaveBeenCalled();
  });

  it('offers activation Retry only after failure and preserves cancellation', async () => {
    subscription.state = { status: 'ready', plan: 'Pro' };
    subscription.connectionError = '';
    renderDialog();
    await press('return');
    expect(screen.getByText('Retry')).toBeTruthy();
    expect(screen.queryByText('Connect')).toBeNull();
    expect(screen.queryByText('Loading models from provider…')).toBeNull();
    await press('return');
    expect(subscription.connect).toHaveBeenCalledOnce();
    await pressEsc();
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('returns from the timeout message without signing out', async () => {
    subscription.state = {
      status: 'timeout',
      message: 'Authentication timed out.',
    };
    renderDialog();
    await press('return');
    expect(screen.getByText('Authentication timed out.')).toBeTruthy();
    await press('x');
    expect(screen.getByText('Connect a Provider')).toBeTruthy();
    expect(subscription.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps a first membership query failure open and retries the query', async () => {
    subscription.state = {
      status: 'query-error',
      message: 'Subscription query failed.',
    };
    renderDialog();
    await press('return');
    expect(screen.getByText('Subscription query failed.')).toBeTruthy();
    expect(
      screen.queryByText(
        'Press any key to return to authentication type selection.',
      ),
    ).toBeNull();
    await press('x');
    expect(screen.getByText('Retry Connection')).toBeTruthy();
    await press('return');
    expect(subscription.checkAgain).toHaveBeenCalledTimes(1);
    expect(subscription.cancel).not.toHaveBeenCalled();
  });
});
