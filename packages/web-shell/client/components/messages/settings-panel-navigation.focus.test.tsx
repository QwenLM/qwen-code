// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';
import {
  useSettingsPanelNavigation,
  type SettingsNavigationSyncController,
} from '../../hooks/use-settings-panel-navigation';

describe('useSettingsPanelNavigation focus deep links', () => {
  it('preserves the last settings scope across a status round trip', () => {
    const openPanel = vi.fn();
    const closeMobileDrawer = vi.fn();
    const setDaemonStatusTabRequest = vi.fn();
    const navigationRef: MutableRefObject<
      SettingsNavigationSyncController | undefined
    > = { current: undefined };

    const { result, rerender } = renderHook(
      ({ activePanel }: { activePanel: string | null }) =>
        useSettingsPanelNavigation({
          activePanel,
          initialConnectionsSettingsCategory: undefined,
          navigation: undefined,
          navigationRef,
          openPanel,
          closeMobileDrawer,
          setDaemonStatusTabRequest,
        }),
      { initialProps: { activePanel: 'settings' as string | null } },
    );

    act(() => {
      result.current.handleSettingsNavigationChange({ scope: 'user' });
    });
    expect(result.current.settingsInitialScope).toBe('user');

    act(() => {
      result.current.handleOpenDaemonStatus();
    });
    rerender({ activePanel: 'status' });
    expect(result.current.settingsInitialScope).toBeUndefined();

    act(() => {
      result.current.handleOpenSettingTarget({
        category: 'General',
        targetId: 'setting:model.reasoningEffort',
      });
    });
    rerender({ activePanel: 'settings' });

    expect(openPanel).toHaveBeenLastCalledWith('settings', {
      category: 'General',
      scope: 'user',
    });
    expect(result.current.settingsInitialScope).toBe('user');
    expect(result.current.settingsInitialCategory).toBe('General');
    expect(result.current.settingsFocusRequest).toEqual({
      targetId: 'setting:model.reasoningEffort',
      nonce: 1,
    });
  });

  it('defers all four cross-link handlers through guardNavigation until confirmed', () => {
    const openPanel = vi.fn();
    const setDaemonStatusTabRequest = vi.fn();
    const guardNavigation = vi.fn<(action: () => void) => void>();
    const navigationRef: MutableRefObject<
      SettingsNavigationSyncController | undefined
    > = { current: undefined };
    const { result } = renderHook(() =>
      useSettingsPanelNavigation({
        activePanel: 'settings',
        initialConnectionsSettingsCategory: undefined,
        navigation: undefined,
        navigationRef,
        openPanel,
        closeMobileDrawer: vi.fn(),
        guardNavigation,
        setDaemonStatusTabRequest,
      }),
    );
    const runGuarded = (invoke: () => void) => {
      guardNavigation.mockClear();
      openPanel.mockClear();
      setDaemonStatusTabRequest.mockClear();
      invoke();
      expect(guardNavigation).toHaveBeenCalledOnce();
      expect(openPanel).not.toHaveBeenCalled();
      expect(setDaemonStatusTabRequest).not.toHaveBeenCalled();
      guardNavigation.mock.calls[0]![0]();
    };

    runGuarded(() => result.current.handleOpenLocalControlSettings());
    expect(openPanel).toHaveBeenCalledWith('settings', { category: 'Daemon' });
    runGuarded(() =>
      result.current.handleOpenSettingTarget({
        category: 'Model',
        targetId: 'setting:model.reasoningEffort',
      }),
    );
    expect(openPanel).toHaveBeenCalledWith('settings', { category: 'Model' });
    runGuarded(() => result.current.handleOpenModelSettings());
    expect(openPanel).toHaveBeenCalledWith('settings', { category: 'Model' });
    runGuarded(() => result.current.handleOpenDaemonStatus());
    expect(setDaemonStatusTabRequest).toHaveBeenCalledOnce();
    expect(openPanel).toHaveBeenCalledWith('status');
  });

  it('tracks the last confirmed settings route across in-panel category changes', () => {
    const replaceSettingsParams = vi.fn();
    const navigation: SettingsNavigationSyncController = {
      route: {
        page: 'settings',
        category: 'Daemon',
        scope: 'workspace',
      },
      revision: 2,
      replaceSettingsParams,
      reconcilePage: vi.fn(),
    };
    const navigationRef: MutableRefObject<
      SettingsNavigationSyncController | undefined
    > = { current: navigation };

    const { result, rerender } = renderHook(
      ({ route }: { route: SettingsNavigationSyncController['route'] }) =>
        useSettingsPanelNavigation({
          activePanel: 'settings',
          initialConnectionsSettingsCategory: undefined,
          navigation: { ...navigation, route },
          navigationRef,
          openPanel: vi.fn(),
          closeMobileDrawer: vi.fn(),
          setDaemonStatusTabRequest: vi.fn(),
        }),
      { initialProps: { route: navigation.route } },
    );

    expect(result.current.lastSettingsRouteRef.current).toEqual({
      category: 'Daemon',
      scope: 'workspace',
    });

    rerender({ route: { page: 'chat', sessionId: 's' } });
    act(() => {
      result.current.handleSettingsNavigationChange({ category: 'Model' });
    });
    expect(result.current.lastSettingsRouteRef.current).toEqual({
      category: 'Model',
      scope: 'workspace',
    });
  });

  it('honors an explicit target scope over the preserved route scope', () => {
    const openPanel = vi.fn();
    const navigationRef: MutableRefObject<
      SettingsNavigationSyncController | undefined
    > = { current: undefined };

    const { result } = renderHook(() =>
      useSettingsPanelNavigation({
        activePanel: 'settings',
        initialConnectionsSettingsCategory: undefined,
        navigation: undefined,
        navigationRef,
        openPanel,
        closeMobileDrawer: vi.fn(),
        setDaemonStatusTabRequest: vi.fn(),
      }),
    );

    act(() => {
      result.current.handleSettingsNavigationChange({ scope: 'user' });
    });
    expect(result.current.settingsInitialScope).toBe('user');

    act(() => {
      result.current.handleOpenSettingTarget({
        category: 'Model',
        targetId: 'setting:serve.newSessionModel',
        scope: 'workspace',
      });
    });

    expect(openPanel).toHaveBeenLastCalledWith('settings', {
      category: 'Model',
      scope: 'workspace',
    });
    expect(result.current.settingsInitialScope).toBe('workspace');
  });
});
