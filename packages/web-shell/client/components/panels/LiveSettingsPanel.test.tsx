// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { UseLiveVoiceSetupResult } from '../../live/useLiveVoiceSetup';
import {
  LiveSettingsPanel,
  type LiveSettingsPanelProps,
} from './LiveSettingsPanel';

vi.mock('../../live/LiveVoiceSettingsCard', () => ({
  LiveVoiceSettingsCard: ({ setup }: { setup: UseLiveVoiceSetupResult }) => (
    <div
      data-testid="live-voice-settings-card"
      data-supported={String(setup.supported)}
    />
  ),
}));

const mountedRoots: Array<{ root: Root; container: HTMLDivElement }> = [];

function renderPanel(overrides: Partial<LiveSettingsPanelProps> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push({ root, container });
  const props: LiveSettingsPanelProps = {
    navigationRailVisible: false,
    onReturnToChat: vi.fn(),
    headingRef: createRef<HTMLHeadingElement>(),
    liveVoicePageSlotRef: createRef<HTMLDivElement>(),
    liveSetup: { supported: true } as unknown as UseLiveVoiceSetupResult,
    settingsLoading: false,
    ...overrides,
  };
  act(() => {
    root.render(
      <I18nProvider language="en-US">
        <LiveSettingsPanel {...props} />
      </I18nProvider>,
    );
  });
  return { container, props };
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!;
    act(() => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
});

describe('LiveSettingsPanel', () => {
  it('renders the voice settings card, refs, and back action when supported', () => {
    const onReturnToChat = vi.fn();
    const headingRef = createRef<HTMLHeadingElement>();
    const slotRef = createRef<HTMLDivElement>();
    const { container } = renderPanel({
      onReturnToChat,
      headingRef,
      liveVoicePageSlotRef: slotRef,
    });

    const page = container.querySelector('[data-testid="live-settings-page"]');
    expect(page).not.toBeNull();
    const heading = container.querySelector('h1');
    expect(heading?.textContent).toBe('Settings');
    expect(headingRef.current).toBe(heading);
    expect(slotRef.current?.hasAttribute('data-live-voice-page-slot')).toBe(
      true,
    );

    const card = container.querySelector(
      '[data-testid="live-voice-settings-card"]',
    );
    expect(card).not.toBeNull();
    expect(card!.getAttribute('data-supported')).toBe('true');

    const back = container.querySelector<HTMLButtonElement>('button');
    expect(back).not.toBeNull();
    expect(back!.getAttribute('aria-label')).toBe('back');
    act(() => {
      back!.click();
    });
    expect(onReturnToChat).toHaveBeenCalledOnce();
  });

  it('omits the back button when the navigation rail is visible', () => {
    const { container } = renderPanel({ navigationRailVisible: true });
    expect(container.querySelector('button')).toBeNull();
  });

  it('renders loading, unavailable, and error status when unsupported', () => {
    const liveSetup = {
      supported: false,
    } as unknown as UseLiveVoiceSetupResult;

    const loading = renderPanel({ liveSetup, settingsLoading: true });
    expect(
      loading.container.querySelector(
        '[data-testid="live-voice-settings-card"]',
      ),
    ).toBeNull();
    expect(
      loading.container.querySelector('[role="status"]')?.textContent,
    ).toBe('Loading...');

    const unavailable = renderPanel({ liveSetup });
    expect(
      unavailable.container.querySelector('[role="status"]')?.textContent,
    ).toBe('Live settings are not available on this server.');

    const errored = renderPanel({
      liveSetup,
      settingsErrorMessage: 'daemon offline',
    });
    expect(
      errored.container.querySelector('[role="status"]')?.textContent,
    ).toBe('daemon offline');
  });
});
