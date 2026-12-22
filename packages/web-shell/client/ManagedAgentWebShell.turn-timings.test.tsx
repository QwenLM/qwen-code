// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';

const observed = vi.hoisted(() => ({
  providers: [] as ManagedAgentProvider[],
}));

vi.mock('./components/managed/ManagedSessionsPage', () => ({
  ManagedSessionsPage: ({
    managedAgentProvider,
  }: {
    managedAgentProvider: ManagedAgentProvider;
  }) => {
    observed.providers.push(managedAgentProvider);
    return <div data-turn-timings-probe />;
  },
}));

import { ManagedAgentWebShell } from './ManagedAgentWebShell';

describe('ManagedAgentWebShell enableTurnTimings forwarding', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    observed.providers = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('omits diagnostics.listTurnTimings when initially mounted with enableTurnTimings={false}', async () => {
    await act(async () => {
      root.render(
        <ManagedAgentWebShell baseUrl="" enableTurnTimings={false} />,
      );
    });

    const provider = observed.providers.at(-1);
    expect(provider).toBeDefined();
    expect(provider?.diagnostics?.listActivity).toBeTypeOf('function');
    expect(provider?.diagnostics?.listTurnTimings).toBeUndefined();
  });

  it('rebuilds the built-in provider when enableTurnTimings toggles at runtime', async () => {
    await act(async () => {
      root.render(
        <ManagedAgentWebShell baseUrl="" enableTurnTimings={false} />,
      );
    });
    const disabledProvider = observed.providers.at(-1);
    expect(disabledProvider?.diagnostics?.listTurnTimings).toBeUndefined();

    await act(async () => {
      root.render(<ManagedAgentWebShell baseUrl="" enableTurnTimings={true} />);
    });
    const enabledProvider = observed.providers.at(-1);
    expect(enabledProvider).not.toBe(disabledProvider);
    expect(enabledProvider?.diagnostics?.listTurnTimings).toBeTypeOf(
      'function',
    );

    await act(async () => {
      root.render(
        <ManagedAgentWebShell baseUrl="" enableTurnTimings={false} />,
      );
    });
    const reDisabledProvider = observed.providers.at(-1);
    expect(reDisabledProvider).not.toBe(enabledProvider);
    expect(reDisabledProvider?.diagnostics?.listTurnTimings).toBeUndefined();
  });

  it('exposes diagnostics.listTurnTimings by default when enableTurnTimings is omitted', async () => {
    await act(async () => {
      root.render(<ManagedAgentWebShell baseUrl="" />);
    });

    const provider = observed.providers.at(-1);
    expect(provider?.diagnostics?.listTurnTimings).toBeTypeOf('function');
  });
});
