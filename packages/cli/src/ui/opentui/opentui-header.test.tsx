/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Tests for the restored OpenTUI header banner: it renders the title, model and
 * directory, and suppresses itself in screen-reader mode or when `ui.hideBanner`
 * is set — the same conditions the ink AppHeader honours.
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';

// theme.ts builds a SyntaxStyle at module scope, which needs the OpenTUI
// native FFI — unavailable in the test runtime. Stub the graphics surface.
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

const mocks = vi.hoisted(() => {
  const state = { dimensions: { width: 110, height: 40 } };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        // jsdom drops unknown props, so the colour-bearing opentui attributes
        // are surfaced as data-* for assertions to pin.
        const dom: Record<string, unknown> = key === undefined ? {} : { key };
        const source = (config ?? {}) as Record<string, unknown>;
        for (const name of ['fg', 'bg', 'borderColor', 'attributes']) {
          if (source[name] !== undefined) dom[`data-${name}`] = source[name];
        }
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          dom,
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

vi.mock('@opentui/react', () => ({
  useTerminalDimensions: () => mocks.state.dimensions,
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { LoadedSettings } from '../../config/settings.js';
import { OpenTuiBanner } from './opentui-header.js';
import { getOpenTuiTheme } from './theme-parity.js';
import { C, applyOpenTuiTheme, applyThemeMode } from './theme.js';

function fakeConfig(overrides: Partial<Config> = {}): Config {
  return {
    getSubscriptionPlan: () => undefined,
    getScreenReader: () => false,
    getCliVersion: () => '9.9.9-test',
    getContentGeneratorConfig: () => ({ contextWindowSize: 1_000_000 }),
    getModelDisplayName: () => 'qwen3-coder-plus',
    getTargetDir: () => '/home/user/projects/qwen-code',
    ...overrides,
  } as unknown as Config;
}

function fakeSettings(ui: Record<string, unknown> = {}): LoadedSettings {
  return {
    merged: { ui },
    isTrusted: true,
    system: { settings: {} },
    workspace: { settings: {} },
    user: { settings: { ui }, path: '/tmp/settings.json' },
    systemDefaults: { settings: {} },
  } as unknown as LoadedSettings;
}

describe('OpenTuiBanner', () => {
  it('renders the title, model and project directory', () => {
    const { container } = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Qwen Code');
    expect(text).toContain('qwen3-coder-plus');
    expect(text).toContain('qwen-code');
  });

  it('refreshes live subscription identity and model, and hides the plan after logout', () => {
    let authType: AuthType | undefined = AuthType.USE_OPENAI;
    let model = 'previous-model';
    let plan: 'plus' | 'pro' | undefined;
    const config = fakeConfig({
      getContentGeneratorConfig: () => ({ authType, model }),
      getModelDisplayName: () => model,
      getSubscriptionPlan: () => plan,
    });
    const settings = fakeSettings();
    const ui = render(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).toContain('API Key');
    expect(ui.container.textContent).toContain('previous-model');
    authType = AuthType.QWEN_SUBSCRIPTION;
    model = 'qwen3.8-max';
    plan = 'pro';
    ui.rerender(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).toContain('qwen3.8-max');
    expect(ui.container.textContent).toContain('Qwen Pro · Qwen Subscription');
    expect(ui.container.textContent).not.toContain('previous-model');
    plan = 'plus';
    ui.rerender(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).toContain('Qwen Plus · Qwen Subscription');
    expect(ui.container.textContent).not.toContain('Qwen Pro');
    model = 'next-model';
    ui.rerender(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).toContain('next-model');
    expect(ui.container.textContent).toContain('Qwen Subscription');
    authType = undefined;
    ui.rerender(<OpenTuiBanner config={config} settings={settings} />);
    expect(ui.container.textContent).not.toContain('Qwen Plus');
    expect(ui.container.textContent).not.toContain('Qwen Subscription');
    ui.unmount();
  });

  it('shows the subscription provider without inventing an unknown plan', () => {
    const ui = render(
      <OpenTuiBanner
        config={fakeConfig({
          getContentGeneratorConfig: () => ({
            authType: AuthType.QWEN_SUBSCRIPTION,
            model: 'qwen3.8-max',
          }),
          getModelDisplayName: () => 'qwen3.8-max',
        })}
        settings={fakeSettings()}
      />,
    );
    expect(ui.container.textContent).toContain('qwen3.8-max');
    expect(ui.container.textContent).toContain('Qwen Subscription');
    expect(ui.container.textContent).not.toContain('Qwen Pro');
    expect(ui.container.textContent).not.toContain('Qwen Plus');
    ui.unmount();
  });

  it.each([undefined, 'Custom subtitle'])(
    'omits the subscription usage tip and renders optional subtitle (%s)',
    (customBannerSubtitle) => {
      const config = fakeConfig({
        getContentGeneratorConfig: () => ({
          authType: AuthType.QWEN_SUBSCRIPTION,
          model: 'qwen3.8-max',
        }),
        getModelDisplayName: () => 'qwen3.8-max',
        getSubscriptionPlan: () => 'pro',
      });
      const ui = render(
        <OpenTuiBanner
          config={config}
          settings={fakeSettings({ customBannerSubtitle })}
        />,
      );
      expect(ui.container.textContent).not.toContain(
        'Tip: Run /usage to see your plan usage.',
      );
      const text = ui.container.textContent ?? '';
      expect(text).toContain('Qwen Code');
      expect(text).toContain('Qwen Pro · Qwen Subscription');
      if (customBannerSubtitle) expect(text).toContain(customBannerSubtitle);
      ui.unmount();
    },
  );

  it.each([
    { hideTips: true, screenReader: false },
    { hideTips: false, screenReader: true },
  ])(
    'respects subscription tip visibility (%j)',
    ({ hideTips, screenReader }) => {
      const config = fakeConfig({
        getContentGeneratorConfig: () => ({
          authType: AuthType.QWEN_SUBSCRIPTION,
          model: 'qwen3.8-max',
        }),
        getScreenReader: () => screenReader,
      });
      const ui = render(
        <OpenTuiBanner config={config} settings={fakeSettings({ hideTips })} />,
      );
      expect(ui.container.textContent).not.toContain(
        'Tip: Run /usage to see your plan usage.',
      );
      ui.unmount();
    },
  );

  it('renders two-tone Qwen logo beside structured borderless metadata grid', () => {
    const ui = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    expect(ui.container.querySelector('[data-bordercolor]')).toBeNull();
    const text = ui.container.textContent ?? '';
    expect(text).toContain('██╔═══██╗');
    expect(text).toContain('Qwen Code');
    expect(text).toContain('model');
    expect(text).toContain('cwd');
    expect(text).not.toContain('Tip: Run /usage to see your plan usage.');
    ui.unmount();
  });

  it('repaints the banner text colors when the theme changes', () => {
    const config = fakeConfig();
    const settings = fakeSettings();
    const { container, rerender } = render(
      <OpenTuiBanner config={config} settings={settings} />,
    );
    const titleFgBefore = container
      .querySelector('[data-attributes="1"]')
      ?.getAttribute('data-fg');
    expect(titleFgBefore).toBe(C.text);

    applyOpenTuiTheme(getOpenTuiTheme('Dracula')!);
    try {
      rerender(<OpenTuiBanner config={config} settings={settings} />);
      const titleFgAfter = container
        .querySelector('[data-attributes="1"]')
        ?.getAttribute('data-fg');
      expect(titleFgAfter).toBe(C.text);
    } finally {
      applyThemeMode('dark');
    }
  });

  it('renders the version reported by the config with a v prefix', () => {
    const { container } = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    expect(container.textContent).toContain('v9.9.9-test');
  });

  it('shows a non-semver version as-is instead of prefixing it', () => {
    const { container } = render(
      <OpenTuiBanner
        config={fakeConfig({
          getCliVersion: () => 'nightly',
        } as Partial<Config>)}
        settings={fakeSettings()}
      />,
    );
    expect(container.textContent).toContain('nightly');
    expect(container.textContent).not.toContain('vnightly');
  });

  it('falls back to unknown rather than an empty label', () => {
    const { container } = render(
      <OpenTuiBanner
        config={fakeConfig({
          getCliVersion: () => undefined,
        } as Partial<Config>)}
        settings={fakeSettings()}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('unknown');
    expect(text).not.toContain('vunknown');
  });

  it('suppresses the banner when ui.hideBanner is set', () => {
    const { container } = render(
      <OpenTuiBanner
        config={fakeConfig()}
        settings={fakeSettings({ hideBanner: true })}
      />,
    );
    expect(container.textContent).toBe('');
  });

  it('suppresses the banner in screen-reader mode', () => {
    const { container } = render(
      <OpenTuiBanner
        config={fakeConfig({ getScreenReader: () => true } as Partial<Config>)}
        settings={fakeSettings()}
      />,
    );
    expect(container.textContent).toBe('');
  });
});

describe('gradient logo and custom art', () => {
  it('renders the default Qwen ASCII logo with the official lavender gradient and supports custom art override', () => {
    const defaultUi = render(
      <OpenTuiBanner config={fakeConfig()} settings={fakeSettings()} />,
    );
    expect(defaultUi.container.textContent).toContain('██╔═══██╗');
    defaultUi.unmount();

    const customUi = render(
      <OpenTuiBanner
        config={fakeConfig()}
        settings={fakeSettings({
          customAsciiArt: { small: 'ACME' },
        })}
      />,
    );
    expect(customUi.container.textContent).toContain('ACME');
    expect(customUi.container.textContent).not.toContain('██╔═══██╗');
    const firstCharSpan = [...customUi.container.querySelectorAll('span')].find(
      (s) => s.textContent === 'A',
    );
    expect(firstCharSpan?.getAttribute('data-fg')).toBe('#a594e8');
    customUi.unmount();
  });
});
