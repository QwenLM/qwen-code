// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from './unsaved-navigation-guard';
import { flush, renderApp, testState } from './test/app-fixture';

describe('App Plugins sidebar navigation', () => {
  it('restarts the Plugins manager when the sidebar Plugins entry is clicked again', async () => {
    const { container } = renderApp();
    await flush();
    const clickPlugins = async () => {
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
    };

    await clickPlugins();
    expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
    expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);

    await clickPlugins();
    expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
    expect(testState.latestPluginManagerProps?.navigationRequest).toBe(2);
  });

  it('defers Plugins navigation reset until an unsaved navigation guard confirms', async () => {
    const guarded: Array<() => void> = [];
    const unregister = registerUnsavedNavigationGuard((proceed) => {
      guarded.push(proceed);
    });
    try {
      const { container } = renderApp();
      await flush();
      const clickPlugins = async () => {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')
            ?.click();
          await Promise.resolve();
        });
        await flush();
      };

      await clickPlugins();
      expect(testState.latestPluginManagerProps).toBeNull();
      expect(guarded).toHaveLength(1);

      await act(async () => {
        continueGuardedNavigation(guarded[0]!);
      });
      await flush();
      expect(testState.latestPluginManagerProps?.initialTab).toBe('extensions');
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);

      await clickPlugins();
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(1);
      expect(guarded).toHaveLength(2);

      await act(async () => {
        continueGuardedNavigation(guarded[1]!);
      });
      await flush();
      expect(testState.latestPluginManagerProps?.navigationRequest).toBe(2);
    } finally {
      unregister();
    }
  });
});
